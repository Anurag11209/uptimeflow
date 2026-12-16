import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { postRaw } from "../src/integrations/http.js";

/**
 * Regression: an outbound delivery (webhook, Slack, Discord, Teams, Telegram)
 * trusted the destination to finish its response.
 *
 *  - The whole response body was buffered, with no size limit, although at
 *    most 500 characters of it are ever used.
 *  - The only timeout was Node's socket-idle timeout, which never fires while
 *    bytes keep arriving.
 *
 * The destination is a URL a tenant chooses. One that answers and then keeps
 * sending held the delivery — and its worker slot — forever, while the worker
 * buffered whatever it sent. Enough of them and no tenant's alerts go out.
 *
 * Every server here is a local listener that misbehaves in one specific way.
 */

const local = { ssrf: { allowPrivate: true } };

interface Receiver {
  url: string;
  /** Resolves when the client's connection to the server has closed. */
  closed: Promise<void>;
  bytesSent: () => number;
}

const servers: http.Server[] = [];
const timers: NodeJS.Timeout[] = [];

afterEach(async () => {
  timers.splice(0).forEach(clearInterval);
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function receiver(handler: (res: http.ServerResponse, socket: Socket) => void): Promise<Receiver> {
  let bytes = 0;
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  const server = http.createServer((req, res) => {
    req.resume();
    const write = res.write.bind(res);
    res.write = ((chunk: string | Buffer, ...rest: unknown[]) => {
      bytes += Buffer.byteLength(chunk);
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof res.write;
    res.socket!.on("close", markClosed);
    handler(res, res.socket!);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    closed,
    bytesSent: () => bytes,
  };
}

/** Keeps writing `chunk` for as long as the connection lasts. */
function streamForever(res: http.ServerResponse, chunk: Buffer, everyMs: number): void {
  const timer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  }, everyMs);
  timers.push(timer);
}

const within = async <T>(ms: number, promise: Promise<T>): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms)),
  ]);

describe("a receiver that never stops sending", () => {
  it("is accepted on its 2xx status without waiting for the body", async () => {
    const r = await receiver((res) => {
      res.writeHead(200, { "x-message-id": "evt_42" });
      streamForever(res, Buffer.alloc(64 * 1024, "x"), 1);
    });

    const result = await within(2000, postRaw(r.url, "{}", local));

    expect(result).toEqual({ ok: true, status: 200, messageId: "evt_42" });
    // …and the connection is dropped rather than left draining.
    await within(2000, r.closed);
  });

  it("is reported as failed after a bounded read of an endless error body", async () => {
    const r = await receiver((res) => {
      res.writeHead(500);
      streamForever(res, Buffer.alloc(64 * 1024, "E"), 1);
    });

    const result = await within(2000, postRaw(r.url, "{}", local));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error).toBe("E".repeat(500));
    await within(2000, r.closed);
  });

  it("stops reading a huge error body long before it has all arrived", async () => {
    const TOTAL = 200 * 1024 * 1024;
    const r = await receiver((res) => {
      res.writeHead(502, { "content-length": String(TOTAL) });
      streamForever(res, Buffer.alloc(256 * 1024, "B"), 1);
    });

    const result = await within(2000, postRaw(r.url, "{}", local));
    await within(2000, r.closed);

    expect(result).toMatchObject({ ok: false, status: 502 });
    expect(result.error).toHaveLength(500);
    expect(r.bytesSent()).toBeLessThan(TOTAL / 4);
  });
});

describe("a receiver that stalls", () => {
  it("times out when it accepts the connection and never answers", async () => {
    const r = await receiver(() => {
      /* say nothing */
    });

    const started = Date.now();
    const result = await within(3000, postRaw(r.url, "{}", { ...local, timeoutMs: 200 }));

    expect(result).toEqual({ ok: false, status: 0, error: "Request timed out" });
    expect(Date.now() - started).toBeLessThan(2000);
    await within(2000, r.closed);
  });

  it("times out when it drips response headers that never finish", async () => {
    const r = await receiver((_res, socket) => {
      socket.write("HTTP/1.1 200 OK\r\n");
      const timer = setInterval(() => socket.writable && socket.write("x-pad: 1\r\n"), 20);
      timers.push(timer);
    });

    const result = await within(3000, postRaw(r.url, "{}", { ...local, timeoutMs: 300 }));

    expect(result).toEqual({ ok: false, status: 0, error: "Request timed out" });
  });

  it("is cut off at the deadline when it drips an error body a byte at a time", async () => {
    // Never idle for long, so a socket-idle timeout alone would wait forever.
    const r = await receiver((res) => {
      res.writeHead(503);
      streamForever(res, Buffer.from("z"), 20);
    });

    const started = Date.now();
    const result = await within(3000, postRaw(r.url, "{}", { ...local, timeoutMs: 300 }));

    // The status had already arrived, so that is what is reported.
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    expect(result.error).toMatch(/^z+$/);
    expect(Date.now() - started).toBeLessThan(2000);
    await within(2000, r.closed);
  });
});

describe("a well-behaved receiver", () => {
  it("reports success, with its message id when it sends one", async () => {
    const withId = await receiver((res) => res.writeHead(202, { "x-message-id": "abc" }).end("ok"));
    const without = await receiver((res) => res.writeHead(204).end());

    expect(await postRaw(withId.url, "{}", local)).toEqual({ ok: true, status: 202, messageId: "abc" });
    expect(await postRaw(without.url, "{}", local)).toEqual({ ok: true, status: 204, messageId: null });
  });

  it("reports a short error body in full", async () => {
    const r = await receiver((res) => res.writeHead(400).end('{"error":"bad signature"}'));

    expect(await postRaw(r.url, "{}", local)).toEqual({
      ok: false,
      status: 400,
      error: '{"error":"bad signature"}',
    });
  });

  it("reports the status alone when the error has no body", async () => {
    const r = await receiver((res) => res.writeHead(404).end());

    expect(await postRaw(r.url, "{}", local)).toEqual({ ok: false, status: 404, error: "HTTP 404" });
  });

  it("keeps the first 500 characters of a long multi-byte error", async () => {
    const r = await receiver((res) => res.writeHead(422).end("é".repeat(5000)));

    const result = await postRaw(r.url, "{}", local);

    expect(result.status).toBe(422);
    expect(result.error).toBe("é".repeat(500));
  });

  it("does not follow a redirect", async () => {
    const r = await receiver((res) => res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }).end());

    expect(await postRaw(r.url, "{}", local)).toMatchObject({ ok: false, status: 302 });
  });

  it("reports a refused connection", async () => {
    const result = await postRaw("http://127.0.0.1:1/hook", "{}", local);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
  });
});

describe("a request that cannot be sent at all", () => {
  it("is a failed delivery, not an exception, and leaves nothing armed behind it", async () => {
    const r = await receiver((res) => res.writeHead(200).end());

    // Node refuses to send a header value with a line break, and says so by
    // throwing from http.request itself.
    const result = await postRaw(r.url, "{}", {
      ...local,
      timeoutMs: 50,
      headers: { "x-note": "line one\nline two" },
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.error).toMatch(/invalid character in header/i);
    // Wait past the deadline: a timer left running against a request that was
    // never created would surface here as an unhandled error.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
});

import { createServer, type AddressInfo, type Server } from "node:net";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pingProbe, sslProbe, tcpProbe } from "../src/index.js";
import type { ProbeContext } from "../src/index.js";
import { snap } from "./fixtures.js";

/**
 * Regression: the raw-socket probes must refuse private targets given as IP
 * literals.
 *
 * They passed `createSecureLookup()` to net/tls and relied on it alone, but
 * Node only calls a custom `lookup` for names — an IP-literal host skips
 * resolution, so 127.0.0.1 / 10.x / 169.254.169.254 connected unchecked and a
 * tenant could map the worker's network (open vs closed ports, TLS handshakes).
 *
 * The package's vitest config allows private networks so the other probe tests
 * can reach loopback fixtures; here the guard is switched back on.
 */

const ctx = (): ProbeContext => ({ signal: new AbortController().signal, now: new Date() });

let server: Server;
let port: number;
let connections: number;

beforeEach(async () => {
  vi.stubEnv("SSRF_ALLOW_PRIVATE_NETWORKS", "false");
  connections = 0;
  // Loopback listener that counts every accepted connection. No host: Node
  // binds the unspecified address, dual-stack wherever IPv6 is available.
  server = createServer((socket) => {
    connections += 1;
    socket.end();
  });
  server.listen(0);
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Give a (wrongly) established connection time to be counted. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const BLOCKED_LITERALS = ["127.0.0.1", "::1", "::ffff:127.0.0.1", "[::1]"];

describe("TCP / PORT / PING probes refuse private IP literals", () => {
  it.each(BLOCKED_LITERALS)("tcpProbe does not connect to %s", async (host) => {
    const out = await tcpProbe(snap({ type: "TCP", host, port }), ctx());
    await settle();
    expect(out.reachable).toBe(false);
    expect(out.errorType).toBe("blocked");
    expect(connections).toBe(0);
  });

  it.each(BLOCKED_LITERALS)("pingProbe does not connect to %s", async (host) => {
    const out = await pingProbe(snap({ type: "PING", host, port }), ctx());
    await settle();
    expect(out.reachable).toBe(false);
    expect(out.errorType).toBe("blocked");
    expect(connections).toBe(0);
  });

  it.each(["10.0.0.5", "172.16.0.1", "192.168.1.1", "169.254.169.254", "169.254.170.2", "100.64.0.1"])(
    "tcpProbe reports %s as blocked without waiting for a timeout",
    async (host) => {
      const started = performance.now();
      const out = await tcpProbe(snap({ type: "TCP", host, port: 80, timeoutSeconds: 30 }), ctx());
      expect(out.errorType).toBe("blocked");
      expect(out.reachable).toBe(false);
      // Rejected before any socket exists, so there is nothing to wait on.
      expect(performance.now() - started).toBeLessThan(1000);
    },
  );

  it("still blocks a name that resolves to loopback (connect-time lookup)", async () => {
    const out = await tcpProbe(snap({ type: "TCP", host: "localhost", port }), ctx());
    await settle();
    expect(out.reachable).toBe(false);
    expect(out.errorType).toBe("blocked");
    expect(connections).toBe(0);
  });

  // Not IP literals to Node, so these take the connect-time lookup, where the
  // resolver expands them to 127.0.0.1 and the guard rejects that address.
  // (Leading-zero forms such as 0177.0.0.1 are deliberately left out: resolvers
  // disagree on octal vs decimal, and the decimal reading is a public address.)
  it.each(["127.1", "2130706433", "0x7f000001"])(
    "tcpProbe never reaches loopback through the shorthand %s",
    async (host) => {
      const out = await tcpProbe(snap({ type: "TCP", host, port }), ctx());
      await settle();
      expect(out.reachable).toBe(false);
      expect(connections).toBe(0);
    },
  );

  it("does not reveal whether the blocked port is open", async () => {
    const open = await tcpProbe(snap({ type: "TCP", host: "127.0.0.1", port }), ctx());
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const closed = await tcpProbe(snap({ type: "TCP", host: "127.0.0.1", port }), ctx());
    // Re-listen so afterEach has something to close.
    server = createServer();
    server.listen(0);
    await once(server, "listening");

    expect({ type: open.errorType, message: open.errorMessage }).toEqual({
      type: closed.errorType,
      message: closed.errorMessage,
    });
    expect(open.errorType).toBe("blocked");
  });
});

describe("SSL probe refuses private IP literals", () => {
  it.each(BLOCKED_LITERALS)("does not connect to host %s", async (host) => {
    const out = await sslProbe(snap({ type: "SSL", url: "https://example.com", host, port }), ctx());
    await settle();
    expect(out.reachable).toBe(false);
    expect(out.errorType).toBe("blocked");
    expect(out.cert).toBeUndefined();
    expect(connections).toBe(0);
  });

  it.each(["https://127.0.0.1", "https://[::1]", "https://[::ffff:127.0.0.1]", "https://localhost"])(
    "does not connect when only the URL names the target (%s)",
    async (origin) => {
      const out = await sslProbe(snap({ type: "SSL", url: `${origin}:${port}/`, host: null }), ctx());
      await settle();
      expect(out.reachable).toBe(false);
      expect(out.errorType).toBe("blocked");
      expect(connections).toBe(0);
    },
  );

  it("blocks the cloud metadata address", async () => {
    const out = await sslProbe(snap({ type: "SSL", url: "https://169.254.169.254/" }), ctx());
    expect(out.errorType).toBe("blocked");
  });
});

describe("with private networks explicitly allowed (self-hosted)", () => {
  it("tcpProbe connects to loopback again", async () => {
    vi.stubEnv("SSRF_ALLOW_PRIVATE_NETWORKS", "true");
    const out = await tcpProbe(snap({ type: "TCP", host: "127.0.0.1", port }), ctx());
    await settle();
    expect(out.reachable).toBe(true);
    expect(connections).toBe(1);
  });
});

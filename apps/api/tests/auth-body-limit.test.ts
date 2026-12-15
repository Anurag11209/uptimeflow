import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { AUTH_BODY_LIMIT_BYTES } from "../src/middleware/auth-request-body.js";
import { buildServer } from "./helpers.js";

/**
 * Regression: `/api/auth/*` accepted a request body of any size.
 *
 * The route is mounted ahead of `express.json()` (Better Auth parses its own
 * bodies), so the API's 1 MB limit never applied to it, and the body was
 * buffered whole before Better Auth — or its rate limiter — saw the request.
 * Anyone could make the API hold an arbitrarily large body in memory without
 * signing in.
 */

const LIMIT = AUTH_BODY_LIMIT_BYTES;

/** An auth handler that records what it was given. */
function recordingAuthHandler() {
  const bodies: string[] = [];
  const contentTypes: (string | null)[] = [];
  const authHandler = async (req: Request) => {
    contentTypes.push(req.headers.get("content-type"));
    // Read twice through clones, as Better Auth's sign-up route does.
    const first = await req.clone().text();
    const second = await req.clone().text();
    expect(second).toBe(first);
    bodies.push(first);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { authHandler, bodies, contentTypes };
}

/** A JSON body of exactly `bytes` bytes. */
function jsonOfSize(bytes: number): string {
  const shell = JSON.stringify({ email: "a@example.com", password: "" });
  return JSON.stringify({ email: "a@example.com", password: "x".repeat(bytes - shell.length) });
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A real listening server, for requests supertest cannot express (chunked uploads). */
async function listen(app: ReturnType<typeof buildServer>): Promise<number> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * Streams `totalBytes` with no Content-Length (chunked transfer encoding) and
 * resolves with the status, or "reset" if the server dropped the connection.
 */
function streamUpload(port: number, totalBytes: number): Promise<{ status: number | "reset"; sent: number }> {
  return new Promise((resolve) => {
    const chunk = Buffer.alloc(64 * 1024, "x");
    let sent = 0;
    let settled = false;
    const done = (status: number | "reset") => {
      if (settled) return;
      settled = true;
      resolve({ status, sent });
      req.destroy();
    };
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/auth/sign-in/email", method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      },
    );
    req.on("error", () => done("reset"));
    const pump = () => {
      while (!settled && sent < totalBytes) {
        sent += chunk.length;
        if (!req.write(chunk)) {
          req.once("drain", pump);
          return;
        }
      }
      if (!settled) req.end();
    };
    pump();
  });
}

describe("an oversized body on /api/auth/*", () => {
  it("is refused with 413 when its declared length is over the limit", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });

    const res = await request(app)
      .post("/api/auth/sign-in/email")
      .set("content-type", "application/json")
      .send(jsonOfSize(LIMIT + 1));

    expect(res.status).toBe(413);
    expect(bodies).toHaveLength(0);
  });

  it("is refused when it is streamed without a declared length", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const port = await listen(buildServer({ authHandler }));

    // Twenty times the limit, chunked: nothing tells the server the size up front.
    const { status } = await streamUpload(port, 20 * LIMIT);

    expect(status).toBe(413);
    expect(bodies).toHaveLength(0);
  });

  it("is refused whatever content type it claims", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });

    for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/octet-stream", "x/unknown"]) {
      const res = await request(app)
        .post("/api/auth/sign-up/email")
        .set("content-type", type)
        .send("x".repeat(LIMIT + 1));
      expect(res.status, type).toBe(413);
    }
    expect(bodies).toHaveLength(0);
  });

  it("is refused on every method that can carry a body", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });
    const big = jsonOfSize(LIMIT + 1);

    for (const method of ["post", "put", "patch", "delete"] as const) {
      const res = await request(app)[method]("/api/auth/organization/update").set("content-type", "application/json").send(big);
      expect(res.status, method).toBe(413);
    }
    expect(bodies).toHaveLength(0);
  });

  it("is refused rather than inflated when compressed", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });
    // 50 MB of zeros compresses to a few tens of kilobytes.
    const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(LIMIT);

    const res = await request(app)
      .post("/api/auth/sign-in/email")
      .set("content-type", "application/json")
      .set("content-encoding", "gzip")
      .send(bomb);

    expect(res.status).toBe(415);
    expect(bodies).toHaveLength(0);
  });
});

describe("an ordinary body on /api/auth/*", () => {
  it("reaches the handler exactly as sent, and can be cloned", async () => {
    const { authHandler, bodies, contentTypes } = recordingAuthHandler();
    const app = buildServer({ authHandler });
    const body = JSON.stringify({ name: "Zoë 測試", email: "zoe@example.com", password: "p@ss word é\n" });

    const res = await request(app).post("/api/auth/sign-up/email").set("content-type", "application/json").send(body);

    expect(res.status).toBe(200);
    expect(bodies).toEqual([body]);
    expect(contentTypes).toEqual(["application/json"]);
  });

  it("is accepted right up to the limit", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });
    const body = jsonOfSize(LIMIT);

    const res = await request(app).post("/api/auth/sign-in/email").set("content-type", "application/json").send(body);

    expect(res.status).toBe(200);
    expect(bodies[0]).toHaveLength(LIMIT);
  });

  it("is passed through untouched when it is a form post", async () => {
    const { authHandler, bodies, contentTypes } = recordingAuthHandler();
    const app = buildServer({ authHandler });
    const body = "code=abc%20123&state=x%2By&user=%7B%22name%22%3A%22A%22%7D";

    await request(app)
      .post("/api/auth/callback/apple")
      .set("content-type", "application/x-www-form-urlencoded")
      .send(body);

    expect(bodies).toEqual([body]);
    expect(contentTypes).toEqual(["application/x-www-form-urlencoded"]);
  });

  it("leaves requests without a body alone", async () => {
    const { authHandler, bodies } = recordingAuthHandler();
    const app = buildServer({ authHandler });

    expect((await request(app).post("/api/auth/sign-out")).status).toBe(200);
    expect((await request(app).get("/api/auth/get-session")).status).toBe(200);

    expect(bodies).toEqual(["", ""]);
  });
});

describe("with the real Better Auth handler", () => {
  function realAuth() {
    const db = { user: [] as unknown[], session: [], account: [], verification: [] };
    const auth = betterAuth({
      baseURL: "http://localhost:4000",
      secret: "s".repeat(32),
      database: memoryAdapter(db as never),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
    });
    return { db, authHandler: (req: Request) => auth.handler(req) };
  }
  const signUp = (app: ReturnType<typeof buildServer>, name: string) =>
    request(app)
      .post("/api/auth/sign-up/email")
      .set("content-type", "application/json")
      .set("origin", "http://localhost:4000")
      .send(JSON.stringify({ name, email: "owner@example.com", password: "a long enough password" }));

  it("still signs a user up", async () => {
    const { db, authHandler } = realAuth();

    const res = await signUp(buildServer({ authHandler }), "Owner");

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("owner@example.com");
    expect(db.user).toHaveLength(1);
  });

  it("creates nothing from an oversized sign-up", async () => {
    const { db, authHandler } = realAuth();

    const res = await signUp(buildServer({ authHandler }), "x".repeat(LIMIT));

    expect(res.status).toBe(413);
    expect(db.user).toHaveLength(0);
  });
});

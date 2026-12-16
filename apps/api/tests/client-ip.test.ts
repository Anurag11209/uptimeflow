import { isIP } from "node:net";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { CLIENT_IP_HEADER } from "@backend-uptime/shared";
import { parseEnv, resolveTrustedProxyHops, type Env } from "../src/env.js";
import type { RateLimiterLike } from "../src/middleware/rate-limit.js";
import { buildServer, testEnv } from "./helpers.js";

/**
 * Regression: the API ran with `trust proxy: true`, so the "client address"
 * was the first X-Forwarded-For value — the one part of that header the client
 * writes itself. Every per-address control keyed on it: sending a different
 * value with each request gave each request a rate-limit bucket of its own,
 * and audit logs recorded whatever address the caller chose.
 *
 * The address is now read a configured number of proxy hops from the right,
 * where only the infrastructure can write.
 */

const envWithHops = (hops: number): Env => ({ ...testEnv, trustedProxyHops: hops });

/** Allows `points` requests per address, like the production limiter. */
const limiterAllowing = (points: number): RateLimiterLike =>
  new RateLimiterMemory({ points, duration: 60 });

/** Records the key each request is counted under. */
function recordingLimiter() {
  const keys: string[] = [];
  const limiter: RateLimiterLike = {
    points: 1000,
    consume: async (key) => {
      keys.push(key);
      return new RateLimiterRes(999, 1000, 1, false);
    },
  };
  return { keys, limiter };
}

/**
 * What the API receives from a load balancer that appends the address it saw:
 * whatever the client put in the header, then the client's real address.
 */
const viaLoadBalancer = (clientSent: string | null, realClient: string) =>
  clientSent ? `${clientSent}, ${realClient}` : realClient;

/** An unauthenticated call to a rate-limited route: 401 until the limit, then 429. */
const call = (app: ReturnType<typeof buildServer>, forwardedFor?: string) => {
  const req = request(app).get("/v1/me");
  return forwardedFor === undefined ? req : req.set("X-Forwarded-For", forwardedFor);
};

describe("rate limiting behind one proxy (TRUSTED_PROXY_HOPS=1)", () => {
  it("counts a client once, whatever address it claims in X-Forwarded-For", async () => {
    const app = buildServer({ env: envWithHops(1), rateLimiter: limiterAllowing(3) });

    const statuses: number[] = [];
    for (let n = 1; n <= 6; n++) {
      statuses.push((await call(app, viaLoadBalancer(`203.0.113.${n}`, "198.51.100.20"))).status);
    }

    expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
  });

  it("is not fooled by several forged entries", async () => {
    const { keys, limiter } = recordingLimiter();
    const app = buildServer({ env: envWithHops(1), rateLimiter: limiter });

    await call(app, viaLoadBalancer("10.0.0.1, 127.0.0.1, 203.0.113.9", "198.51.100.20"));

    expect(keys).toEqual(["198.51.100.20"]);
  });

  it("counts two clients separately", async () => {
    const app = buildServer({ env: envWithHops(1), rateLimiter: limiterAllowing(2) });

    for (let n = 0; n < 2; n++) await call(app, viaLoadBalancer(null, "198.51.100.20"));
    expect((await call(app, viaLoadBalancer(null, "198.51.100.20"))).status).toBe(429);

    expect((await call(app, viaLoadBalancer(null, "198.51.100.21"))).status).toBe(401);
  });
});

describe("rate limiting with no proxy (TRUSTED_PROXY_HOPS=0)", () => {
  it("ignores X-Forwarded-For entirely and counts the connection's own address", async () => {
    const app = buildServer({ env: envWithHops(0), rateLimiter: limiterAllowing(3) });

    const statuses: number[] = [];
    for (let n = 1; n <= 5; n++) statuses.push((await call(app, `203.0.113.${n}`)).status);

    expect(statuses).toEqual([401, 401, 401, 429, 429]);
  });

  it("is the default when the environment does not say otherwise", async () => {
    const { keys, limiter } = recordingLimiter();
    // testEnv carries no hop count at all.
    const app = buildServer({ rateLimiter: limiter });

    await call(app, "203.0.113.5");

    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toBe("203.0.113.5");
    expect(isIP(keys[0]!.replace(/^::ffff:/, ""))).not.toBe(0);
  });
});

describe("rate limiting behind a CDN and a load balancer (TRUSTED_PROXY_HOPS=2)", () => {
  it("reads the address two hops back and nothing further left", async () => {
    const { keys, limiter } = recordingLimiter();
    const app = buildServer({ env: envWithHops(2), rateLimiter: limiter });

    // forged by the client, then the client as the CDN saw it, then the CDN
    // as the load balancer saw it.
    await call(app, "203.0.113.9, 198.51.100.20, 192.0.2.44");

    expect(keys).toEqual(["198.51.100.20"]);
  });
});

describe("the address handed to the auth layer", () => {
  function captureAuthRequests() {
    const seen: (string | null)[] = [];
    const authHandler = async (req: Request) => {
      seen.push(req.headers.get(CLIENT_IP_HEADER));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    return { seen, authHandler };
  }

  it("is the trusted address, replacing anything the client sent under that name", async () => {
    const { seen, authHandler } = captureAuthRequests();
    const app = buildServer({ env: envWithHops(1), authHandler });

    await request(app)
      .post("/api/auth/sign-in/email")
      .set("X-Forwarded-For", viaLoadBalancer("203.0.113.9", "198.51.100.20"))
      .set("CF-Connecting-IP", "203.0.113.9")
      .set(CLIENT_IP_HEADER, "203.0.113.9")
      .send({ email: "a@example.com", password: "x" });

    expect(seen).toEqual(["198.51.100.20"]);
  });

  it("is the connection's own address when no proxy is trusted", async () => {
    const { seen, authHandler } = captureAuthRequests();
    const app = buildServer({ env: envWithHops(0), authHandler });

    await request(app)
      .get("/api/auth/get-session")
      .set("X-Forwarded-For", "203.0.113.9")
      .set(CLIENT_IP_HEADER, "203.0.113.9");

    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe("203.0.113.9");
    expect(isIP(seen[0]!.replace(/^::ffff:/, ""))).not.toBe(0);
  });
});

describe("TRUSTED_PROXY_HOPS", () => {
  it("defaults to one hop (the load balancer) in production and none elsewhere", () => {
    expect(resolveTrustedProxyHops({ NODE_ENV: "production" })).toBe(1);
    expect(resolveTrustedProxyHops({ NODE_ENV: "development" })).toBe(0);
    expect(resolveTrustedProxyHops({ NODE_ENV: "test" })).toBe(0);
  });

  it("is used as given, including an explicit zero in production", () => {
    expect(resolveTrustedProxyHops({ NODE_ENV: "production", TRUSTED_PROXY_HOPS: 0 })).toBe(0);
    expect(resolveTrustedProxyHops({ NODE_ENV: "production", TRUSTED_PROXY_HOPS: 2 })).toBe(2);
    expect(resolveTrustedProxyHops({ NODE_ENV: "development", TRUSTED_PROXY_HOPS: 1 })).toBe(1);
  });

  it("is read from the environment as a whole number", () => {
    const base = {
      NODE_ENV: "development",
      DATABASE_URL: "postgresql://test:test@localhost:5432/test",
      REDIS_URL: "redis://localhost:6379",
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "http://localhost:4000",
      WEB_URL: "http://localhost:3000",
      EMAIL_FROM: "test@test.local",
    };
    expect(parseEnv({ ...base, TRUSTED_PROXY_HOPS: "2" }).trustedProxyHops).toBe(2);
    expect(parseEnv({ ...base, TRUSTED_PROXY_HOPS: "0" }).trustedProxyHops).toBe(0);
    expect(parseEnv(base).trustedProxyHops).toBe(0);
  });
});

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecondaryStorage, type SecondaryStorage } from "../src/index.js";

/**
 * The secondary storage against a real Redis: the increment script and GETDEL
 * are only proven by the server that runs them.
 *
 * Runs when REDIS_URL is set, the same way the *.db.test.ts files run when
 * DATABASE_URL is (for example `docker run -p 127.0.0.1:56379:6379
 * redis:7-alpine`, then REDIS_URL=redis://127.0.0.1:56379). Skipped otherwise.
 * Every key it writes carries a marker unique to the run and is removed
 * afterwards; nothing else in the database is read or changed.
 */

const url = process.env.REDIS_URL;
const suite = url ? describe : describe.skip;

const BASE = "http://localhost:4000";
const IP_HEADER = "x-test-client-ip";
// Unique to this run, and shaped like an address so it can key a rate limit.
const RUN = `${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const MARK = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const address = (n: number) => `198.${RUN}.${n}`;

suite("secondary storage on a real Redis", () => {
  let redis: Redis;
  let storage: SecondaryStorage;

  beforeAll(() => {
    redis = new Redis(url!, { maxRetriesPerRequest: 1 });
    storage = createSecondaryStorage(redis);
  });

  afterAll(async () => {
    const keys = [...(await redis.keys(`ba:*${MARK}*`)), ...(await redis.keys(`ba:*198.${RUN}.*`))];
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it("counts concurrent increments exactly", async () => {
    const key = `${MARK}:counter`;

    const counts = await Promise.all(Array.from({ length: 200 }, () => storage.increment!(key, 60)));

    expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(await redis.get(`ba:${key}`)).toBe("200");
  });

  it("gives the counter its lifetime once and never extends it", async () => {
    const key = `${MARK}:lifetime`;

    await storage.increment!(key, 100);
    expect(await redis.ttl(`ba:${key}`)).toBeGreaterThan(90);

    // Part of the window has passed…
    await redis.expire(`ba:${key}`, 40);
    // …and a later attempt, even one asking for longer, does not restart it.
    expect(await storage.increment!(key, 100)).toBe(2);
    const remaining = await redis.ttl(`ba:${key}`);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(40);
  });

  it("replaces a record left by the previous limiter with a fresh counter", async () => {
    const key = `${MARK}:legacy`;
    // What read-then-write limiting stored under the same key.
    await redis.set(`ba:${key}`, JSON.stringify({ key, count: 2, lastRequest: Date.now() }), "EX", 60);

    expect(await storage.increment!(key, 10)).toBe(1);
    expect(await redis.get(`ba:${key}`)).toBe("1");
    const remaining = await redis.ttl(`ba:${key}`);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(10);
    expect(await storage.increment!(key, 10)).toBe(2);
  });

  it("gives an expiry to a counter that has none", async () => {
    const key = `${MARK}:immortal`;
    await redis.set(`ba:${key}`, "5");
    expect(await redis.ttl(`ba:${key}`)).toBe(-1);

    expect(await storage.increment!(key, 30)).toBe(6);

    const remaining = await redis.ttl(`ba:${key}`);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(30);
  });

  it("rounds a fractional lifetime up rather than to nothing", async () => {
    const key = `${MARK}:fraction`;

    expect(await storage.increment!(key, 0.2)).toBe(1);

    expect(await redis.ttl(`ba:${key}`)).toBe(1);
  });

  it("hands a single-use value to exactly one of many concurrent readers", async () => {
    const key = `${MARK}:one-time`;
    await storage.set(key, "the value", 60);

    const results = await Promise.all(Array.from({ length: 50 }, () => storage.getAndDelete!(key)));

    expect(results.filter((value) => value !== null)).toEqual(["the value"]);
    expect(await redis.exists(`ba:${key}`)).toBe(0);
  });

  // ── The limiter itself, end to end ────────────────────────────────────────

  function makeAuth(secondaryStorage: SecondaryStorage) {
    const db = { user: [], session: [], account: [], verification: [], rateLimit: [] };
    return betterAuth({
      baseURL: BASE,
      secret: "s".repeat(32),
      database: memoryAdapter(db as never),
      emailAndPassword: { enabled: true },
      secondaryStorage,
      rateLimit: { enabled: true, storage: "secondary-storage", window: 60, max: 100 },
      advanced: { ipAddress: { ipAddressHeaders: [IP_HEADER] } },
    });
  }

  async function simultaneousGuesses(secondaryStorage: SecondaryStorage, from: string, attempts: number): Promise<number> {
    const auth = makeAuth(secondaryStorage);
    const responses = await Promise.all(
      Array.from({ length: attempts }, (_, n) =>
        auth.handler(
          new Request(`${BASE}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: BASE, [IP_HEADER]: from },
            body: JSON.stringify({ email: "owner@example.com", password: `guess number ${n}` }),
          }),
        ),
      ),
    );
    return responses.filter((response) => response.status !== 429).length;
  }

  it("lets exactly three of thirty simultaneous sign-in attempts through", async () => {
    expect(await simultaneousGuesses(storage, address(1), 30)).toBe(3);
  });

  // Every attempt that gets past the limiter goes on to a real password hash,
  // which is slow by design. The control lets all of its attempts through, so
  // it sends fewer and is given room to finish on a busy machine.
  it("let more than three through when the storage could only read, then write", async () => {
    // The control: the storage as it was, on the same server.
    const legacy: SecondaryStorage = {
      get: (key) => redis.get(`ba:${key}`),
      set: async (key, value, ttl) => {
        if (ttl) await redis.set(`ba:${key}`, value, "EX", ttl);
        else await redis.set(`ba:${key}`, value);
      },
      delete: async (key) => {
        await redis.del(`ba:${key}`);
      },
    };

    expect(await simultaneousGuesses(legacy, address(2), 8)).toBeGreaterThan(3);
  }, 30_000);
});

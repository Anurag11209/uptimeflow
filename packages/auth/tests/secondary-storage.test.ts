import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { createAuth, createSecondaryStorage, type SecondaryStorage } from "../src/index.js";

/**
 * Regression: the auth rate limiter could be outrun.
 *
 * The secondary storage handed to Better Auth implemented `get`, `set` and
 * `delete` only. Without an atomic `increment`, the limiter reads the count,
 * decides, and writes it back — so requests sent together all read the same
 * count and all pass. "3 sign-in attempts per 10 seconds" held only for a
 * caller who waited between attempts. The same limiter is the only brake on
 * guessing passwords and two-factor codes.
 *
 * Without an atomic `getAndDelete`, single-use values (password-reset tokens)
 * were read and then deleted under a lock that exists only inside one process.
 *
 * These tests use a stand-in for Redis in which every command takes a turn of
 * the event loop, as a network round trip does — which is what lets commands
 * from concurrent requests interleave. secondary-storage.redis.test.ts runs the
 * same adapter against a real server.
 */

const BASE = "http://localhost:4000";
const IP_HEADER = "x-test-client-ip";

/** One turn of the event loop: the gap a real round trip leaves for other requests. */
const roundTrip = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeRedis {
  readonly store = new Map<string, { value: string; expiresAt: number | null }>();
  readonly commands: string[] = [];

  private live(key: string) {
    const entry = this.store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string) {
    this.commands.push("get");
    await roundTrip();
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string | number, mode?: "EX", seconds?: number) {
    this.commands.push("set");
    await roundTrip();
    this.store.set(key, { value: String(value), expiresAt: mode === "EX" ? Date.now() + seconds! * 1000 : null });
    return "OK";
  }

  async del(key: string) {
    this.commands.push("del");
    await roundTrip();
    return this.store.delete(key) ? 1 : 0;
  }

  /** GETDEL: read and remove in one step. */
  async getdel(key: string) {
    this.commands.push("getdel");
    await roundTrip();
    const value = this.live(key)?.value ?? null;
    this.store.delete(key);
    return value;
  }

  /** The increment script, run in one step as a Redis script is. */
  async eval(_script: string, _numKeys: number, key: string, seconds: number) {
    this.commands.push("eval");
    await roundTrip();
    const entry = this.live(key);
    const current = entry ? Number(entry.value) : 0;
    if (entry && !Number.isInteger(current)) {
      this.store.set(key, { value: "1", expiresAt: Date.now() + seconds * 1000 });
      return 1;
    }
    const count = current + 1;
    const expiresAt = entry?.expiresAt ?? Date.now() + seconds * 1000;
    this.store.set(key, { value: String(count), expiresAt });
    return count;
  }

  ttl(key: string): number {
    const entry = this.live(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : Math.ceil((entry.expiresAt - Date.now()) / 1000);
  }
}

const asRedis = (fake: FakeRedis) => fake as unknown as Redis;

/** The storage as it was: read, write and delete, and nothing atomic. */
function legacyStorage(fake: FakeRedis): SecondaryStorage {
  return {
    get: (key) => fake.get(`ba:${key}`),
    set: async (key, value, ttl) => {
      if (ttl) await fake.set(`ba:${key}`, value, "EX", ttl);
      else await fake.set(`ba:${key}`, value);
    },
    delete: async (key) => {
      await fake.del(`ba:${key}`);
    },
  };
}

function makeAuth(storage: SecondaryStorage, onResetToken: (token: string) => void = () => {}) {
  const db = { user: [], session: [], account: [], verification: [], rateLimit: [] };
  return betterAuth({
    baseURL: BASE,
    secret: "s".repeat(32),
    database: memoryAdapter(db as never),
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ token }) => onResetToken(token),
    },
    secondaryStorage: storage,
    // As in production: counters in secondary storage. Better Auth's own rule
    // for sign-in is 3 attempts per 10 seconds per address.
    rateLimit: { enabled: true, storage: "secondary-storage", window: 60, max: 100 },
    advanced: { ipAddress: { ipAddressHeaders: [IP_HEADER] } },
  });
}

type Auth = ReturnType<typeof makeAuth>;

function post(auth: Auth, path: string, body: unknown, address?: string) {
  return auth.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, ...(address ? { [IP_HEADER]: address } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

const guess = (auth: Auth, n: number, address: string) =>
  post(auth, "/sign-in/email", { email: "owner@example.com", password: `guess number ${n}` }, address);

const SIGN_IN_LIMIT = 3;
const notLimited = (statuses: number[]) => statuses.filter((status) => status !== 429).length;

// Every attempt that gets past the limiter goes on to a real password hash,
// which is slow by design. The controls let all of theirs through, so they
// send fewer and are given room to finish on a busy machine.
const CONTROL_ATTEMPTS = 8;
const CONTROL_TIMEOUT_MS = 30_000;

describe("sign-in attempts sent at the same moment", () => {
  it("are counted one by one: only the allowed number get through", async () => {
    const auth = makeAuth(createSecondaryStorage(asRedis(new FakeRedis())));

    const responses = await Promise.all(Array.from({ length: 20 }, (_, n) => guess(auth, n, "198.51.100.1")));
    const statuses = responses.map((response) => response.status);

    expect(notLimited(statuses)).toBe(SIGN_IN_LIMIT);
    expect(statuses.filter((status) => status === 429)).toHaveLength(20 - SIGN_IN_LIMIT);
  });

  it(
    "all got through with storage that could only read, then write",
    async () => {
      // The control: simultaneous requests against the storage as it was.
      const auth = makeAuth(legacyStorage(new FakeRedis()));

      const responses = await Promise.all(
        Array.from({ length: CONTROL_ATTEMPTS }, (_, n) => guess(auth, n, "198.51.100.2")),
      );

      expect(notLimited(responses.map((response) => response.status))).toBeGreaterThan(SIGN_IN_LIMIT);
    },
    CONTROL_TIMEOUT_MS,
  );

  it("are limited per address, not across addresses", async () => {
    const auth = makeAuth(createSecondaryStorage(asRedis(new FakeRedis())));

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, n) => guess(auth, n, `198.51.100.${10 + (n % 2)}`)),
    );

    expect(notLimited(responses.map((response) => response.status))).toBe(2 * SIGN_IN_LIMIT);
  });
});

describe("sign-in attempts sent one after another", () => {
  it("are limited exactly as before", async () => {
    const auth = makeAuth(createSecondaryStorage(asRedis(new FakeRedis())));

    const statuses: number[] = [];
    for (let n = 0; n < 5; n++) statuses.push((await guess(auth, n, "198.51.100.20")).status);

    expect(statuses.slice(0, SIGN_IN_LIMIT).every((status) => status !== 429)).toBe(true);
    expect(statuses.slice(SIGN_IN_LIMIT)).toEqual([429, 429]);
  });
});

describe("a password-reset token", () => {
  it("is kept in this storage and works exactly once, even when used twice at the same moment", async () => {
    const fake = new FakeRedis();
    let token = "";
    const auth = makeAuth(createSecondaryStorage(asRedis(fake)), (issued) => (token = issued));
    await auth.api.signUpEmail({ body: { name: "Owner", email: "owner@example.com", password: "the first password" } });
    await auth.api.requestPasswordReset({ body: { email: "owner@example.com", redirectTo: "/reset-password" } });
    expect(token).not.toBe("");
    const pending = () => [...fake.store.keys()].filter((key) => key.startsWith("ba:verification:"));
    expect(pending()).toHaveLength(1);

    const use = (n: number) => post(auth, "/reset-password", { newPassword: `a new password ${n}`, token });
    const statuses = (await Promise.all([use(1), use(2)])).map((response) => response.status).sort();

    expect(statuses).toEqual([200, 400]);
    expect(pending()).toEqual([]);
    // It was taken with the one-step read-and-delete, not a read followed by a delete.
    expect(fake.commands).toContain("getdel");
  });
});

describe("createSecondaryStorage", () => {
  it("counts from one and gives the counter its lifetime once", async () => {
    const fake = new FakeRedis();
    const storage = createSecondaryStorage(asRedis(fake));

    expect(await storage.increment!("rl:a", 10)).toBe(1);
    expect(await storage.increment!("rl:a", 10)).toBe(2);
    expect(await storage.increment!("rl:a", 999)).toBe(3);

    expect(fake.store.get("ba:rl:a")?.value).toBe("3");
    expect(fake.ttl("ba:rl:a")).toBeLessThanOrEqual(10);
    expect(fake.ttl("ba:rl:a")).toBeGreaterThan(0);
  });

  it("hands a stored value to exactly one of many readers", async () => {
    const storage = createSecondaryStorage(asRedis(new FakeRedis()));
    await storage.set("verification:one-time", "the value", 60);

    const results = await Promise.all(Array.from({ length: 10 }, () => storage.getAndDelete!("verification:one-time")));

    expect(results.filter((value) => value !== null)).toEqual(["the value"]);
    expect(await storage.get("verification:one-time")).toBeNull();
  });

  it("still reads, writes and deletes under the ba: prefix", async () => {
    const fake = new FakeRedis();
    const storage = createSecondaryStorage(asRedis(fake));

    await storage.set("session:abc", "payload", 30);
    await storage.set("flag", "on");

    expect(await storage.get("session:abc")).toBe("payload");
    expect([...fake.store.keys()].sort()).toEqual(["ba:flag", "ba:session:abc"]);
    expect(fake.ttl("ba:session:abc")).toBeGreaterThan(0);
    expect(fake.ttl("ba:flag")).toBe(-1);

    await storage.delete("session:abc");
    expect(await storage.get("session:abc")).toBeNull();
  });
});

describe("the production auth configuration", () => {
  it("gives Better Auth the atomic operations, so it never falls back to read-then-write", () => {
    const auth = createAuth({
      prisma: {} as never,
      redis: {} as never,
      emailQueue: {} as never,
      secret: "s".repeat(32),
      baseUrl: BASE,
      webUrl: "http://localhost:3000",
      isProduction: true,
    });

    const storage = auth.options.secondaryStorage;
    expect(typeof storage?.increment).toBe("function");
    expect(typeof storage?.getAndDelete).toBe("function");
    expect(auth.options.rateLimit).toMatchObject({ enabled: true, storage: "secondary-storage" });
  });
});

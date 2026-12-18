import { describe, expect, it } from "vitest";
import { createTtlCache } from "../src/ttl-cache.js";

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createTtlCache", () => {
  it("serves a value for exactly its TTL — never older (no stale-while-revalidate)", async () => {
    const c = clock();
    const cache = createTtlCache<string>({ ttlMs: 2_000, now: c.now });
    let loads = 0;
    const load = async () => `v${++loads}`;
    expect(await cache.get("k", load)).toBe("v1");
    c.advance(1_999);
    expect(await cache.get("k", load)).toBe("v1");
    c.advance(1);
    expect(await cache.get("k", load)).toBe("v2"); // expired: loaded fresh, old value not served
    expect(loads).toBe(2);
  });

  it("shares one load among concurrent misses (single flight)", async () => {
    const cache = createTtlCache<number>({ ttlMs: 1_000 });
    const d = deferred<number>();
    let loads = 0;
    const load = () => {
      loads++;
      return d.promise;
    };
    const all = Promise.all(Array.from({ length: 50 }, () => cache.get("k", load)));
    d.resolve(7);
    expect(await all).toEqual(Array(50).fill(7));
    expect(loads).toBe(1);
  });

  it("does not cache failures", async () => {
    const cache = createTtlCache<string>({ ttlMs: 60_000 });
    await expect(cache.get("k", async () => Promise.reject(new Error("api down")))).rejects.toThrow("api down");
    expect(await cache.get("k", async () => "ok")).toBe("ok");
  });

  it("keys are independent", async () => {
    const cache = createTtlCache<string>({ ttlMs: 60_000 });
    expect(await cache.get("a", async () => "A")).toBe("A");
    expect(await cache.get("b", async () => "B")).toBe("B");
  });

  it("clear() drops entries and does not let an older in-flight load repopulate", async () => {
    const cache = createTtlCache<string>({ ttlMs: 60_000 });
    const before = deferred<string>();
    const pending = cache.get("k", () => before.promise); // started before the write
    cache.clear(); // the write
    const after = cache.get("k", async () => "after"); // new load, not joined to the old one
    before.resolve("before");
    expect(await pending).toBe("before"); // its own caller still gets its answer
    expect(await after).toBe("after");
    expect(await cache.get("k", async () => "reloaded")).toBe("after"); // cached: the newer value
  });

  it("keeps single flight for a newer load when an older one settles after clear()", async () => {
    const cache = createTtlCache<string>({ ttlMs: 60_000 });
    const old = deferred<string>();
    const fresh = deferred<string>();
    void cache.get("k", () => old.promise);
    cache.clear();
    let freshLoads = 0;
    const first = cache.get("k", () => {
      freshLoads++;
      return fresh.promise;
    });
    old.resolve("old"); // must not remove the newer in-flight entry
    await Promise.resolve();
    const second = cache.get("k", () => {
      freshLoads++;
      return fresh.promise;
    });
    fresh.resolve("new");
    expect(await Promise.all([first, second])).toEqual(["new", "new"]);
    expect(freshLoads).toBe(1);
  });

  it("bounds the number of entries, dropping the oldest", async () => {
    const cache = createTtlCache<number>({ ttlMs: 60_000, maxEntries: 2 });
    await cache.get("a", async () => 1);
    await cache.get("b", async () => 2);
    await cache.get("c", async () => 3);
    expect(cache.size).toBe(2);
    expect(await cache.get("a", async () => 10)).toBe(10); // evicted, reloaded
  });
});

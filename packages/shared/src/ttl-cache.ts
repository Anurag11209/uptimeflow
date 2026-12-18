/**
 * A short, STRICT time-to-live cache with single-flight loads.
 *
 * Strict: an entry older than the TTL is never served. There is no
 * stale-while-revalidate, so the TTL is a hard upper bound on how stale a
 * value can be. (The public status page used to read through Next's
 * `revalidate`, which is stale-while-revalidate: the first visitor after a
 * quiet spell got whatever was cached before an outage, however old.)
 *
 * Single flight: concurrent misses for the same key share one load, so a burst
 * of callers at the moment an entry expires costs one load, not one each.
 * Failures are not cached; the next call tries again.
 *
 * clear() also discards loads already in flight, so a load that started before
 * a write cannot repopulate the cache with what it read before that write.
 */
export interface TtlCache<V> {
  get(key: string, load: () => Promise<V>): Promise<V>;
  clear(): void;
  readonly size: number;
}

export function createTtlCache<V>(options: {
  ttlMs: number;
  /** Bound on stored keys; the oldest entry goes first. Default 2,000. */
  maxEntries?: number;
  now?: () => number;
}): TtlCache<V> {
  const ttlMs = options.ttlMs;
  const maxEntries = options.maxEntries ?? 2_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { value: V; expiresAt: number }>();
  const inflight = new Map<string, Promise<V>>();
  // Bumped by clear(): a load that started before a clear must not repopulate
  // the cache with what it read before the write that caused the clear.
  let generation = 0;

  return {
    async get(key, load) {
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now()) return hit.value;
      if (hit) entries.delete(key);

      const pending = inflight.get(key);
      if (pending) return pending;

      const startedIn = generation;
      const promise: Promise<V> = load().then(
        (value) => {
          // Only our own entry: after a clear() a newer load may own the key.
          if (inflight.get(key) === promise) inflight.delete(key);
          if (startedIn === generation) {
            entries.delete(key); // re-insert at the end: Map order is age order
            entries.set(key, { value, expiresAt: now() + ttlMs });
            while (entries.size > maxEntries) {
              const oldest = entries.keys().next().value;
              if (oldest === undefined) break;
              entries.delete(oldest);
            }
          }
          return value;
        },
        (err: unknown) => {
          if (inflight.get(key) === promise) inflight.delete(key);
          throw err;
        },
      );
      inflight.set(key, promise);
      return promise;
    },
    clear() {
      generation++;
      entries.clear();
      inflight.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

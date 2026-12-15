import type { betterAuth } from "better-auth";
import type { Redis } from "ioredis";

/** What Better Auth asks of its secondary storage. */
export type SecondaryStorage = NonNullable<Parameters<typeof betterAuth>[0]["secondaryStorage"]>;

const PREFIX = "ba:";

/**
 * Add one to a counter, giving it its lifetime when it is created.
 *
 * It is one script so the steps cannot come apart: two callers can never read
 * the same count, and a counter can never be left without an expiry — which
 * would keep a caller locked out for good.
 *
 * Two repairs, for values this script did not write:
 *  - a value that is not a number (the JSON record the previous, read-then-write
 *    limiter kept under the same key) is replaced by a fresh counter, so a
 *    deploy does not fail requests while old records age out;
 *  - a counter that has no expiry is given one.
 */
export const INCREMENT_SCRIPT = `
local count = redis.pcall('INCR', KEYS[1])
if type(count) == 'table' then
  redis.call('SET', KEYS[1], 1, 'EX', ARGV[1])
  return 1
end
if count == 1 or redis.call('TTL', KEYS[1]) == -1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

/**
 * Better Auth's secondary storage on Redis: sessions, single-use verification
 * values (password-reset tokens among them) and rate-limit counters.
 *
 * `get`, `set` and `delete` are all the interface requires, but two things
 * built on them alone are only as strong as the gap between a read and the
 * write that follows it:
 *
 *  - Rate limits. Without `increment`, Better Auth reads the count, decides,
 *    then writes it back. Requests sent together all read the same count and
 *    all pass, so "3 sign-in attempts per 10 seconds" holds only for a caller
 *    who waits between attempts.
 *  - Single-use values. Without `getAndDelete`, a value is read and then
 *    deleted, guarded by a lock that exists only inside one process. Two API
 *    tasks can both read it before either deletes it.
 *
 * Both operations are therefore done by Redis itself, in one step.
 */
export function createSecondaryStorage(redis: Redis): SecondaryStorage {
  const prefixed = (key: string): string => `${PREFIX}${key}`;

  return {
    get: (key) => redis.get(prefixed(key)),

    set: async (key, value, ttl) => {
      if (ttl) await redis.set(prefixed(key), value, "EX", ttl);
      else await redis.set(prefixed(key), value);
    },

    delete: async (key) => {
      await redis.del(prefixed(key));
    },

    // GETDEL: the value goes to exactly one caller.
    getAndDelete: (key) => redis.getdel(prefixed(key)),

    increment: async (key, ttl) => {
      const seconds = Math.max(1, Math.ceil(ttl));
      return Number(await redis.eval(INCREMENT_SCRIPT, 1, prefixed(key), seconds));
    },
  };
}

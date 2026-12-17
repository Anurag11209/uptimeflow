/**
 * Live updates for an open public status page. Pure and dependency-free so the
 * timing rules are unit-tested (tests/status-live.test.ts); the browser side is
 * app/status/[slug]/live-refresh.tsx and the endpoint it polls is
 * app/status/[slug]/live/route.ts.
 *
 * Target: an open page shows a committed status change within 15 s.
 *
 *   API read cache (STATUS_PAGE_CACHE_TTL_MS)     ≤ 2 s
 *   web live-read cache (LIVE_READ_TTL_MS)        ≤ 1 s
 *   poll interval incl. jitter (LIVE_POLL_MS)     ≤ 8.8 s
 *   live check + page refresh                     ≈ 0.3 s locally
 *
 * so about 12 s at worst and half that typically. A poll is one small
 * same-origin request answered from the web server's 1 s cache; polling stops
 * while the tab is hidden.
 */

/** Base interval between live checks while the page is visible. */
export const LIVE_POLL_MS = 8_000;
/** Ceiling for the back-off after failed checks. */
export const LIVE_POLL_MAX_MS = 60_000;
/** Longest Retry-After honoured. */
export const RETRY_AFTER_MAX_MS = 600_000;
/**
 * After asking for a refresh, check again this soon. With several web or API
 * processes, the refresh can be served by one whose cache still holds the
 * previous status for up to its TTL; the quick recheck catches that instead of
 * waiting a whole interval.
 */
export const LIVE_RECHECK_MS = 2_500;

/**
 * Delay before the next live check: the base interval with ±10% jitter (so a
 * crowd of tabs opened by the same alert spread out), doubled per consecutive
 * failure up to a minute, and never sooner than a server's Retry-After (itself
 * capped at ten minutes, so a bad header cannot stop updates for good).
 */
export function nextPollDelay(options: {
  failures?: number;
  retryAfterMs?: number | null;
  random?: () => number;
}): number {
  const failures = Math.max(0, options.failures ?? 0);
  const random = options.random ?? Math.random;
  const backoff = Math.min(LIVE_POLL_MS * 2 ** failures, LIVE_POLL_MAX_MS);
  const jittered = Math.round(backoff * (0.9 + 0.2 * random()));
  const floor = Math.min(Math.max(options.retryAfterMs ?? 0, 0), RETRY_AFTER_MAX_MS);
  return Math.max(jittered, floor);
}

/** Retry-After in ms (delta-seconds or HTTP date); null when absent/invalid. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Fingerprint of everything the page shows from the live read (overall status,
 * components, active notices and their updates, page text). The server renders
 * it into the page; the live endpoint answers it; a difference means "refresh".
 * 53-bit string hash (cyrb53): collisions are irrelevant at this scale and it
 * runs anywhere without node:crypto.
 */
export function statusVersion(page: unknown): string {
  const text = JSON.stringify(page) ?? "";
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * The version an open page compares against: everything it renders from the
 * live reads. The page and the live endpoint both call this with the API's
 * JSON as parsed, so the same data always gives the same version. A failed
 * notices read counts as "no notices": the page rendered without them, and
 * the next successful check differs and refreshes it.
 */
export function liveVersion(page: unknown, incidents: { items: unknown[] } | null): string {
  return statusVersion({ page, incidents: incidents?.items ?? null });
}

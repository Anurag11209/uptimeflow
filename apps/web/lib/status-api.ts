import { createTtlCache } from "@backend-uptime/shared";
import type { PublicStatusPage, PublicStatusIncident, StatusHistory } from "./status";

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/*
 * How fresh each public read is.
 *
 * The page's status and its notices ("live reads") are fetched with `no-store`
 * through a strict 1 s in-process cache, for page renders and for the live
 * endpoint open pages poll. They used to go through Next's data cache with
 * `revalidate: 30`, which is stale-while-revalidate, per web server: a request
 * after the 30 s window still got the OLD copy and only triggered a refetch in
 * the background. A busy page lagged ~17–26 s after a change, and the first
 * visitor after a quiet spell saw the page as it was before the outage,
 * however long ago that was (measured 2026-12-17 against a production build).
 *
 * Strict means an entry older than its TTL is never served, so freshness is
 * bounded: 1 s here plus the API's own read cache (STATUS_PAGE_CACHE_TTL_MS,
 * 2 s). The cache also keeps API traffic independent of the audience: however
 * many visitors and open tabs a page has during an incident, each web server
 * makes at most one live read per page per second.
 *
 * The 90-day uptime history changes by the day, so it keeps a 30 s revalidate.
 */
export const LIVE_READ_TTL_MS = 1_000;
const liveReads = createTtlCache<unknown>({ ttlMs: LIVE_READ_TTL_MS, maxEntries: 1_000 });

const LIVE = { cache: "no-store" } as const;
const HISTORY = { next: { revalidate: 30 } } as const;

async function getJson<T>(path: string, policy: typeof LIVE | typeof HISTORY): Promise<T | null> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Accept: "application/json" },
    ...policy,
  });
  if (res.status === 404) return null;
  // The page fetch gates notFound and rethrows to the error boundary; the
  // supplementary reads are caught by the page and degrade to "not shown".
  if (!res.ok) throw new Error(`status ${res.status} from ${path}`);
  return (await res.json()) as T;
}

function live<T>(path: string): Promise<T | null> {
  return liveReads.get(path, () => getJson<T>(path, LIVE)) as Promise<T | null>;
}

export function fetchStatusPage(slug: string): Promise<PublicStatusPage | null> {
  return live<PublicStatusPage>(`/status/${encodeURIComponent(slug)}`);
}

export function fetchStatusHistory(slug: string, days = 90): Promise<StatusHistory | null> {
  return getJson<StatusHistory>(`/status/${encodeURIComponent(slug)}/history?days=${days}`, HISTORY);
}

export interface IncidentsPage {
  items: PublicStatusIncident[];
  nextCursor: string | null;
}

export function fetchStatusIncidents(slug: string): Promise<IncidentsPage | null> {
  return live<IncidentsPage>(`/status/${encodeURIComponent(slug)}/incidents`);
}

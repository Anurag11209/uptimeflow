import { createTtlCache } from "@backend-uptime/shared";
import type { StatusPageService } from "./status-page.service.js";

/*
 * Public status reads (GET /status/:slug, /incidents, /history) are served
 * through a strict short-TTL cache per API process (STATUS_PAGE_CACHE_TTL_MS).
 *
 * Why: the public page now reads its status fresh (no stale-while-revalidate)
 * and open pages poll for changes, so these reads must stay cheap however many
 * visitors a page has during an incident, and however often the API is called
 * directly (these GETs are public and not rate limited). With the cache, each
 * API process queries the database at most once per page per TTL.
 *
 * The TTL is also the most a public read can lag the database; strict means
 * nothing older than it is ever served.
 */

/** Methods that change what a public read returns; each clears the cache. */
const MUTATIONS = [
  "create",
  "update",
  "remove",
  "createComponent",
  "updateComponent",
  "deleteComponent",
  "reorderComponents",
  "openIncident",
  "addIncidentUpdate",
] as const satisfies readonly (keyof StatusPageService)[];

/**
 * The status page service with its three public reads served through a strict
 * TTL cache. Writes made through this same process (an operator publishing an
 * update) clear it, so they show on the next read. Writes made elsewhere — the
 * worker opening an incident, or another API process — show within `ttlMs`.
 *
 * ttlMs <= 0 returns the service unchanged (tests, or to switch caching off).
 */
export function withPublicReadCache(
  service: StatusPageService,
  options: { ttlMs: number; maxEntries?: number; now?: () => number },
): StatusPageService {
  if (!(options.ttlMs > 0)) return service;
  // One cache for the three reads; keys are namespaced. Values are the
  // service's own results (including null for "no such public page").
  const cache = createTtlCache<unknown>(options);

  const cached: StatusPageService = {
    ...service,
    getPublicPage: (slug) =>
      cache.get(`page\u0000${slug}`, () => service.getPublicPage(slug)) as ReturnType<
        StatusPageService["getPublicPage"]
      >,
    listPublicIncidents: (slug, query) =>
      cache.get(`incidents\u0000${slug}\u0000${query.limit}\u0000${query.cursor ?? ""}`, () =>
        service.listPublicIncidents(slug, query),
      ) as ReturnType<StatusPageService["listPublicIncidents"]>,
    getHistory: (slug, windowDays) =>
      cache.get(`history\u0000${slug}\u0000${windowDays}`, () => service.getHistory(slug, windowDays)) as ReturnType<
        StatusPageService["getHistory"]
      >,
  };

  for (const name of MUTATIONS) {
    const original = service[name] as (...args: unknown[]) => Promise<unknown>;
    (cached as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      try {
        return await original.apply(service, args);
      } finally {
        // Also on failure: a write that threw may still have committed.
        cache.clear();
      }
    };
  }
  return cached;
}

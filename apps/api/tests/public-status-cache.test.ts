import { describe, expect, it } from "vitest";
import request from "supertest";
import type { Env } from "../src/env.js";
import { withPublicReadCache } from "../src/services/public-status-cache.js";
import type { PublicStatusPage, StatusPageService } from "../src/services/status-page.service.js";
import { buildServer, testEnv } from "./helpers.js";

const PAGE: PublicStatusPage = {
  name: "Acme",
  slug: "acme",
  description: null,
  branding: null,
  overallStatus: "OPERATIONAL",
  components: [],
  activeIncidents: [],
  updatedAt: new Date("2026-12-17T00:00:00Z"),
};

/** A status page service whose public reads count their calls. */
function countingService() {
  const calls = { page: 0, incidents: 0, history: 0, openIncident: 0 };
  let status: PublicStatusPage["overallStatus"] = "OPERATIONAL";
  const service = {
    getPublicPage: async (slug: string) => {
      calls.page++;
      return slug === "acme" ? { ...PAGE, overallStatus: status } : null;
    },
    listPublicIncidents: async () => {
      calls.incidents++;
      return { items: [], nextCursor: null };
    },
    getHistory: async () => {
      calls.history++;
      return { windowDays: 90, overallUptimePct: 100, components: [] };
    },
    openIncident: async () => {
      calls.openIncident++;
      status = "MAJOR_OUTAGE";
      return null;
    },
  } as unknown as StatusPageService;
  return { service, calls, setStatus: (s: typeof status) => void (status = s) };
}

describe("withPublicReadCache", () => {
  it("serves repeated reads from the cache within the TTL", async () => {
    let t = 0;
    const { service, calls } = countingService();
    const cached = withPublicReadCache(service, { ttlMs: 2_000, now: () => t });
    for (let i = 0; i < 10; i++) await cached.getPublicPage("acme");
    expect(calls.page).toBe(1);
    t = 2_000;
    await cached.getPublicPage("acme");
    expect(calls.page).toBe(2);
  });

  it("bounds staleness by the TTL: a change made elsewhere shows once it expires", async () => {
    let t = 0;
    const { service, setStatus } = countingService();
    const cached = withPublicReadCache(service, { ttlMs: 2_000, now: () => t });
    expect((await cached.getPublicPage("acme"))?.overallStatus).toBe("OPERATIONAL");
    setStatus("MAJOR_OUTAGE"); // e.g. the worker opened an incident
    t = 1_999;
    expect((await cached.getPublicPage("acme"))?.overallStatus).toBe("OPERATIONAL");
    t = 2_000;
    expect((await cached.getPublicPage("acme"))?.overallStatus).toBe("MAJOR_OUTAGE");
  });

  it("clears on a write made through it, so an operator's update shows at once", async () => {
    const { service, calls } = countingService();
    const cached = withPublicReadCache(service, { ttlMs: 60_000 });
    expect((await cached.getPublicPage("acme"))?.overallStatus).toBe("OPERATIONAL");
    await cached.openIncident("org", "page", { title: "t", body: "b" }, { userId: "u", actorType: "user" });
    expect(calls.openIncident).toBe(1);
    expect((await cached.getPublicPage("acme"))?.overallStatus).toBe("MAJOR_OUTAGE");
  });

  it("keys incidents by cursor and limit, history by window", async () => {
    const { service, calls } = countingService();
    const cached = withPublicReadCache(service, { ttlMs: 60_000 });
    await cached.listPublicIncidents("acme", { limit: 20 });
    await cached.listPublicIncidents("acme", { limit: 20 });
    await cached.listPublicIncidents("acme", { limit: 20, cursor: "c2" });
    await cached.getHistory("acme", 90);
    await cached.getHistory("acme", 30);
    expect(calls.incidents).toBe(2);
    expect(calls.history).toBe(2);
  });

  it("is a no-op with a TTL of 0", async () => {
    const { service } = countingService();
    expect(withPublicReadCache(service, { ttlMs: 0 })).toBe(service);
  });
});

describe("public status routes over HTTP", () => {
  it("send Cache-Control: no-cache with an ETag, and 304 when unchanged", async () => {
    const { service } = countingService();
    const app = buildServer({ services: { statusPages: service } });
    for (const path of ["/status/acme", "/status/acme/incidents", "/status/acme/history"]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers.etag).toBeTruthy();
      const again = await request(app).get(path).set("If-None-Match", res.headers.etag!);
      expect(again.status).toBe(304);
    }
  });

  it("serve a crowd of visitors with one read per TTL when the cache is on", async () => {
    const { service, calls } = countingService();
    const env = { ...testEnv, STATUS_PAGE_CACHE_TTL_MS: 2_000 } as Env;
    const app = buildServer({ env, services: { statusPages: service } });
    const responses = await Promise.all(Array.from({ length: 25 }, () => request(app).get("/status/acme")));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(calls.page).toBe(1);
  });
});

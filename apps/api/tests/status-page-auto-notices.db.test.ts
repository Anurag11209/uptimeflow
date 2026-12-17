import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  createStatusNoticePublisher,
  processCheckResult,
  type MonitorSnapshot,
  type ProbeOutcome,
} from "@backend-uptime/monitoring";
import { createStatusPageService } from "../src/services/status-page.service.js";
import { buildServer } from "./helpers.js";

/**
 * Signed-out view of an outage and its recovery, end to end against a real
 * PostgreSQL: the real result pipeline opens and resolves the monitor
 * incident (and, for an opted-in page, its automatic notice), and the real
 * server answers the public status routes with no session at all.
 *
 * Covers: outage and recovery as the public sees them, the opt-in being off
 * (banner and component still update; no written notice; manual publishing
 * unchanged), duplicate open/recovery events, the heartbeat ingest resolving a
 * notice, and that nothing internal — monitor name, target URL, raw probe
 * error, a responder's private note, internal ids — reaches a public response.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

const RUN = `autonotice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG = `${RUN}_org`;
const slug = (s: string) => `${RUN}-${s}`.replace(/_/g, "-");

const MONITOR_NAME = "prod-billing-db-primary (internal)";
const MONITOR_URL = "https://10.20.30.40:8443/healthz?token=internal-probe-token";
const RAW_ERROR = "connect ECONNREFUSED 10.20.30.40:8443 (billing-db.internal)";
const PRIVATE_NOTE = "Private: failing over to replica db-7; customer refunds team informed";

const down: ProbeOutcome = {
  status: "DOWN",
  responseMs: 0,
  errorType: "connect",
  errorMessage: RAW_ERROR,
  validations: [],
  attempts: 1,
};
const up: ProbeOutcome = { status: "UP", statusCode: 200, responseMs: 42, validations: [], attempts: 1 };

describeDb("public status page during an outage and recovery (signed out, PostgreSQL)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof buildServer>;
  let monitorId: string;
  let heartbeatId: string;
  let autoPageId: string;
  let manualPageId: string;
  const internalIds: string[] = [];

  const publisher = () => createStatusNoticePublisher({ prisma });

  function snapshot(id: string, health: MonitorSnapshot["health"], type: MonitorSnapshot["type"] = "HTTP"): MonitorSnapshot {
    return {
      id,
      organizationId: ORG,
      name: MONITOR_NAME,
      type,
      url: type === "HTTP" ? MONITOR_URL : null,
      host: null,
      port: null,
      httpMethod: "GET",
      requestHeaders: null,
      requestBody: null,
      expectedStatus: 200,
      keyword: null,
      keywordInverted: false,
      followRedirects: true,
      verifySsl: true,
      timeoutSeconds: 10,
      retries: 0,
      intervalSeconds: 30,
      failureThreshold: 1,
      successThreshold: 1,
      escalationPolicyId: null,
      health,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastCheckedAt: null,
      assertions: [],
    };
  }

  /** Every public response for a page, as one string, for leak checks. */
  async function everythingPublic(pageSlug: string): Promise<string> {
    const paths = [`/status/${pageSlug}`, `/status/${pageSlug}/incidents`, `/status/${pageSlug}/history?days=30`];
    const bodies = await Promise.all(paths.map((p) => request(app).get(p)));
    for (const b of bodies) expect(b.status).toBe(200);
    return bodies.map((b) => b.text).join("\n");
  }

  function expectNothingInternal(text: string) {
    for (const secret of [
      MONITOR_NAME,
      "prod-billing",
      "10.20.30.40",
      "internal-probe-token",
      "ECONNREFUSED",
      "billing-db.internal",
      PRIVATE_NOTE,
      "replica db-7",
      "sourceIncidentId",
      "automation",
      ...internalIds,
    ]) {
      expect(text, `public response leaks ${JSON.stringify(secret)}`).not.toContain(secret);
    }
  }

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    app = buildServer({ prisma });
    await prisma.organization.create({ data: { id: ORG, name: ORG, slug: ORG.replace(/_/g, "-") } });
    const m = await prisma.monitor.create({
      data: { organizationId: ORG, name: MONITOR_NAME, type: "HTTP", url: MONITOR_URL, health: "UP" },
      select: { id: true },
    });
    monitorId = m.id;
    const hb = await prisma.monitor.create({
      data: { organizationId: ORG, name: `${MONITOR_NAME} cron`, type: "HEARTBEAT", health: "UP" },
      select: { id: true },
    });
    heartbeatId = hb.id;
    internalIds.push(monitorId, heartbeatId);

    const auto = await prisma.statusPage.create({
      data: { organizationId: ORG, slug: slug("auto"), name: "Acme", autoIncidentNotices: true },
      select: { id: true },
    });
    autoPageId = auto.id;
    await prisma.statusPageComponent.createMany({
      data: [
        { statusPageId: autoPageId, name: "Checkout API", monitorId, position: 0 },
        { statusPageId: autoPageId, name: "Website", position: 1 },
        { statusPageId: autoPageId, name: "Nightly exports", monitorId: heartbeatId, position: 2 },
      ],
    });
    // An existing page: never touched the setting, so it is off.
    const manual = await prisma.statusPage.create({
      data: { organizationId: ORG, slug: slug("manual"), name: "Acme Partners" },
      select: { id: true },
    });
    manualPageId = manual.id;
    await prisma.statusPageComponent.create({
      data: { statusPageId: manualPageId, name: "Partner API", monitorId, position: 0 },
    });
  });

  afterAll(async () => {
    await prisma?.organization.deleteMany({ where: { id: ORG } }).catch(() => undefined);
    await prisma?.$disconnect();
  });

  it("before the outage: operational, no notices", async () => {
    const res = await request(app).get(`/status/${slug("auto")}`);
    expect(res.status).toBe(200);
    expect(res.body.overallStatus).toBe("OPERATIONAL");
    expect(res.body.activeIncidents).toEqual([]);
  });

  it("outage: component and banner change, one automatic notice in public words", async () => {
    const r = await processCheckResult(prisma, snapshot(monitorId, "UP"), down, {
      region: "NA_EAST",
      statusNotices: publisher(),
    });
    expect(r.transition).toBe("down");
    internalIds.push(r.incidentId!);
    // A responder's private note on the internal incident.
    await prisma.incidentEvent.create({ data: { incidentId: r.incidentId!, type: "COMMENT", message: PRIVATE_NOTE } });

    const res = await request(app).get(`/status/${slug("auto")}`);
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body.overallStatus).toBe("MAJOR_OUTAGE");
    const byName = Object.fromEntries(res.body.components.map((c: { name: string; status: string }) => [c.name, c.status]));
    expect(byName).toEqual({ "Checkout API": "MAJOR_OUTAGE", Website: "OPERATIONAL", "Nightly exports": "OPERATIONAL" });
    expect(res.body.activeIncidents).toHaveLength(1);
    const notice = res.body.activeIncidents[0];
    expect(notice).toMatchObject({ title: "Service disruption: Checkout API", status: "INVESTIGATING", impact: "MAJOR" });
    expect(notice.updates).toHaveLength(1);
    expect(notice.updates[0].body).toMatch(/^We are investigating a disruption affecting Checkout API\./);
    expect(Object.keys(notice).sort()).toEqual(
      ["createdAt", "id", "impact", "resolvedAt", "startedAt", "status", "title", "updates"].sort(),
    );

    expectNothingInternal(await everythingPublic(slug("auto")));
  });

  it("opt-in off: the page shows the outage but publishes no written notice", async () => {
    const res = await request(app).get(`/status/${slug("manual")}`);
    expect(res.body.overallStatus).toBe("MAJOR_OUTAGE");
    expect(res.body.components[0]).toMatchObject({ name: "Partner API", status: "MAJOR_OUTAGE" });
    expect(res.body.activeIncidents).toEqual([]);
    expect((await request(app).get(`/status/${slug("manual")}/incidents`)).body.items).toEqual([]);
    expectNothingInternal(await everythingPublic(slug("manual")));
  });

  it("a duplicate open (stale snapshot from another region or a retry) adds nothing", async () => {
    const r = await processCheckResult(prisma, snapshot(monitorId, "UP"), down, {
      region: "EU_WEST",
      statusNotices: publisher(),
    });
    expect(r.transition).toBeNull();
    const res = await request(app).get(`/status/${slug("auto")}`);
    expect(res.body.activeIncidents).toHaveLength(1);
    expect(res.body.activeIncidents[0].updates).toHaveLength(1);
  });

  it("serves live reads revalidated, never stale from an HTTP cache", async () => {
    const first = await request(app).get(`/status/${slug("auto")}`);
    expect(first.headers["cache-control"]).toBe("no-cache");
    expect(first.headers.etag).toBeTruthy();
    const again = await request(app).get(`/status/${slug("auto")}`).set("If-None-Match", first.headers.etag!);
    expect(again.status).toBe(304);
    for (const p of [`/status/${slug("auto")}/incidents`, `/status/${slug("auto")}/history`]) {
      expect((await request(app).get(p)).headers["cache-control"]).toBe("no-cache");
    }
  });

  it("recovery: the same notice is updated and resolved; the page is operational", async () => {
    const before = (await request(app).get(`/status/${slug("auto")}`)).body.activeIncidents[0];
    const r = await processCheckResult(prisma, snapshot(monitorId, "DOWN"), up, {
      region: "NA_EAST",
      statusNotices: publisher(),
    });
    expect(r.transition).toBe("recovered");

    const page = (await request(app).get(`/status/${slug("auto")}`)).body;
    expect(page.overallStatus).toBe("OPERATIONAL");
    expect(page.activeIncidents).toEqual([]);
    const items = (await request(app).get(`/status/${slug("auto")}/incidents`)).body.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: before.id, title: before.title, status: "RESOLVED" });
    expect(items[0].resolvedAt).not.toBeNull();
    expect(items[0].updates.map((u: { status: string }) => u.status)).toEqual(["RESOLVED", "INVESTIGATING"]);
    expect(items[0].updates[0].body).toMatch(/^Service has been restored for Checkout API\./);

    // Recovery delivered again: still one resolution.
    await processCheckResult(prisma, snapshot(monitorId, "DOWN"), up, { region: "EU_WEST", statusNotices: publisher() });
    await publisher().incidentResolved(r.incidentId!);
    const again = (await request(app).get(`/status/${slug("auto")}/incidents`)).body.items;
    expect(again).toHaveLength(1);
    expect(again[0].updates).toHaveLength(2);

    expectNothingInternal(await everythingPublic(slug("auto")));
  });

  it("opt-in off: manual publishing works as before", async () => {
    // openIncident does not consult plan limits (only page creation does).
    const planLimits = {} as Parameters<typeof createStatusPageService>[0]["planLimits"];
    const service = createStatusPageService({ prisma, webUrl: "http://localhost:3000", planLimits });
    const opened = await service.openIncident(
      ORG,
      manualPageId,
      { title: "Partner API maintenance follow-up", body: "We are looking into slow partner syncs.", impact: "MINOR" },
      { userId: null, actorType: "api_key" },
    );
    expect(opened).not.toBeNull();
    const res = await request(app).get(`/status/${slug("manual")}`);
    expect(res.body.activeIncidents.map((i: { title: string }) => i.title)).toEqual(["Partner API maintenance follow-up"]);
  });

  it("a heartbeat ping that ends an outage resolves its notice through the API", async () => {
    const r = await processCheckResult(prisma, snapshot(heartbeatId, "UP", "HEARTBEAT"), down, {
      region: "NA_EAST",
      statusNotices: publisher(),
    });
    expect(r.transition).toBe("down");
    internalIds.push(r.incidentId!);
    let page = (await request(app).get(`/status/${slug("auto")}`)).body;
    expect(page.activeIncidents.map((i: { title: string }) => i.title)).toEqual(["Service disruption: Nightly exports"]);

    const ping = await request(app).post(`/v1/heartbeats/${heartbeatId}`);
    expect(ping.status).toBe(202);

    page = (await request(app).get(`/status/${slug("auto")}`)).body;
    expect(page.activeIncidents).toEqual([]);
    const items = (await request(app).get(`/status/${slug("auto")}/incidents`)).body.items;
    const exports = items.find((i: { title: string }) => i.title === "Service disruption: Nightly exports");
    expect(exports).toMatchObject({ status: "RESOLVED" });
    expectNothingInternal(await everythingPublic(slug("auto")));
  });
});

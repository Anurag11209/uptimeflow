import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  createStatusNoticePublisher,
  type StatusNoticeEvent,
  type StatusNoticeNotifier,
} from "../src/index.js";

/**
 * Automatic status-page notices against a real PostgreSQL.
 *
 * The guarantees under test are the database's: unique indexes decide who
 * publishes, a conditional UPDATE inside a transaction decides who resolves.
 * A fake could only prove the code asked for them. Duplicate and concurrent
 * events are run for real (Promise.all on separate pooled connections).
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

const RUN = `notices_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG = `${RUN}_org`;
const OTHER_ORG = `${RUN}_other`;

// Internal details that must never reach a public notice.
const MONITOR_NAME = "prod-billing-db-primary (internal)";
const MONITOR_URL = "https://10.20.30.40:8443/healthz?token=internal-probe-token";
const RAW_ERROR = "connect ECONNREFUSED 10.20.30.40:8443";
const PRIVATE_NOTE = "Private: failover to replica db-7 started by the on-call";
const INTERNAL = [MONITOR_NAME, "10.20.30.40", "internal-probe-token", "ECONNREFUSED", "replica db-7", "on-call"];

describeDb("automatic status notices (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let seq = 0;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    for (const id of [ORG, OTHER_ORG]) {
      await prisma.organization.create({ data: { id, name: id, slug: id.replace(/_/g, "-") } });
    }
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function monitor(org = ORG): Promise<string> {
    const m = await prisma.monitor.create({
      data: { organizationId: org, name: MONITOR_NAME, type: "HTTP", url: MONITOR_URL },
      select: { id: true },
    });
    return m.id;
  }

  async function page(opts: { auto: boolean; org?: string; deleted?: boolean; name?: string }): Promise<string> {
    seq++;
    const p = await prisma.statusPage.create({
      data: {
        organizationId: opts.org ?? ORG,
        slug: `${RUN}-p${seq}`.replace(/_/g, "-"),
        name: opts.name ?? `Acme ${seq}`,
        autoIncidentNotices: opts.auto,
        deletedAt: opts.deleted ? new Date() : null,
      },
      select: { id: true },
    });
    return p.id;
  }

  async function component(statusPageId: string, name: string, monitorId: string | null, position = 0) {
    await prisma.statusPageComponent.create({ data: { statusPageId, name, monitorId, position } });
  }

  /** What the pipeline writes when a check fails: incident + raw error + a responder's private note. */
  async function openIncident(monitorId: string, org = ORG): Promise<string> {
    const incident = await prisma.incident.create({
      data: {
        organizationId: org,
        monitorId,
        title: `${MONITOR_NAME} is down`,
        summary: RAW_ERROR,
        cause: "connect",
        fingerprint: `${monitorId}:down`,
        events: {
          create: [
            { type: "DETECTED", message: RAW_ERROR },
            { type: "COMMENT", message: PRIVATE_NOTE },
          ],
        },
      },
      select: { id: true },
    });
    return incident.id;
  }

  async function resolveIncident(id: string) {
    await prisma.incident.update({ where: { id }, data: { status: "RESOLVED", resolvedAt: new Date() } });
  }

  function spyNotifier(): { notifier: StatusNoticeNotifier; events: StatusNoticeEvent[] } {
    const events: StatusNoticeEvent[] = [];
    return { events, notifier: { notify: async (e) => void events.push(e) } };
  }

  async function noticesOn(statusPageId: string) {
    return prisma.statusPageIncident.findMany({
      where: { statusPageId },
      orderBy: { createdAt: "asc" },
      include: { updates: { orderBy: { createdAt: "asc" } } },
    });
  }

  function expectNoInternalDetails(text: string) {
    for (const secret of INTERNAL) expect(text).not.toContain(secret);
  }

  it("publishes nothing for a page that has not opted in (the default)", async () => {
    const m = await monitor();
    const p = await prisma.statusPage.create({
      data: { organizationId: ORG, slug: `${RUN}-default`.replace(/_/g, "-"), name: "Default" },
      select: { id: true, autoIncidentNotices: true },
    });
    expect(p.autoIncidentNotices).toBe(false); // existing and new pages default off
    await component(p.id, "Checkout API", m);
    const { notifier, events } = spyNotifier();
    const incidentId = await openIncident(m);

    const result = await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId);
    expect(result).toEqual({ published: 0, resolved: 0, alreadyDone: 0 });
    expect(await noticesOn(p.id)).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("publishes one notice in public words and resolves that same notice on recovery", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Checkout API", m);
    await component(p, "Website", null, 1); // not linked: not named
    const { notifier, events } = spyNotifier();
    const publisher = createStatusNoticePublisher({ prisma, notifier });
    const incidentId = await openIncident(m);

    expect(await publisher.incidentOpened(incidentId)).toEqual({ published: 1, resolved: 0, alreadyDone: 0 });
    let [notice, ...rest] = await noticesOn(p);
    expect(rest).toHaveLength(0);
    expect(notice!).toMatchObject({
      title: "Service disruption: Checkout API",
      status: "INVESTIGATING",
      impact: "MAJOR",
      sourceIncidentId: incidentId,
      resolvedAt: null,
    });
    expect(notice!.updates).toHaveLength(1);
    expect(notice!.updates[0]).toMatchObject({ status: "INVESTIGATING", automation: "OPENED" });
    expect(notice!.updates[0]!.body).toContain("disruption affecting Checkout API");
    expect(events.map((e) => [e.phase, e.noticeId])).toEqual([["opened", notice!.id]]);

    await resolveIncident(incidentId);
    expect(await publisher.incidentResolved(incidentId)).toEqual({ published: 0, resolved: 1, alreadyDone: 0 });
    [notice] = await noticesOn(p);
    expect(notice!.status).toBe("RESOLVED");
    expect(notice!.resolvedAt).not.toBeNull();
    expect(notice!.updates.map((u) => [u.status, u.automation])).toEqual([
      ["INVESTIGATING", "OPENED"],
      ["RESOLVED", "RESOLVED"],
    ]);
    expect(notice!.updates[1]!.body).toContain("Service has been restored for Checkout API");
    expect(events.map((e) => e.phase)).toEqual(["opened", "resolved"]);

    // Nothing internal in anything public or in the subscriber email payloads.
    const publicText = JSON.stringify([notice!.title, notice!.updates.map((u) => u.body), events]);
    expectNoInternalDetails(publicText);
    expect(publicText).not.toContain(MONITOR_URL);
  });

  it("collapses duplicate and concurrent opens into one notice and one email", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Search", m);
    const { notifier, events } = spyNotifier();
    const incidentId = await openIncident(m);

    // Five publishers at once (regions/retries), each its own instance.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId)),
    );
    // ...and a late retry after the fact.
    results.push(await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId));

    expect(results.reduce((n, r) => n + r.published, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.alreadyDone, 0)).toBe(5);
    const notices = await noticesOn(p);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.updates).toHaveLength(1);
    expect(events.filter((e) => e.phase === "opened")).toHaveLength(1);
  });

  it("applies concurrent and repeated recoveries once", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Payments", m);
    const { notifier, events } = spyNotifier();
    const incidentId = await openIncident(m);
    await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId);
    await resolveIncident(incidentId);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => createStatusNoticePublisher({ prisma, notifier }).incidentResolved(incidentId)),
    );
    results.push(await createStatusNoticePublisher({ prisma, notifier }).incidentResolved(incidentId));

    expect(results.reduce((n, r) => n + r.resolved, 0)).toBe(1);
    const [notice] = await noticesOn(p);
    expect(notice!.status).toBe("RESOLVED");
    expect(notice!.updates.filter((u) => u.status === "RESOLVED")).toHaveLength(1);
    expect(events.filter((e) => e.phase === "resolved")).toHaveLength(1);
  });

  it("keeps a person's updates and appends the automatic resolution after them", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "API", m);
    // Explicit, well-separated times: ordering must not depend on clocks.
    const publisher = createStatusNoticePublisher({ prisma, now: () => new Date(Date.now() + 120_000) });
    const incidentId = await openIncident(m);
    await publisher.incidentOpened(incidentId);
    const [opened] = await noticesOn(p);

    // A person posts their own words in between (as addIncidentUpdate does).
    const manualBody = "We have identified a faulty deploy and are rolling it back.";
    await prisma.statusPageIncidentUpdate.create({
      data: { incidentId: opened!.id, status: "IDENTIFIED", body: manualBody, createdAt: new Date(Date.now() + 60_000) },
    });
    await prisma.statusPageIncident.update({ where: { id: opened!.id }, data: { status: "IDENTIFIED" } });

    await resolveIncident(incidentId);
    await publisher.incidentResolved(incidentId);

    const [notice] = await noticesOn(p);
    expect(notice!.title).toBe(opened!.title);
    expect(notice!.status).toBe("RESOLVED");
    expect(notice!.updates.map((u) => [u.status, u.body === manualBody, u.automation])).toEqual([
      ["INVESTIGATING", false, "OPENED"],
      ["IDENTIFIED", true, null],
      ["RESOLVED", false, "RESOLVED"],
    ]);
  });

  it("adds nothing when a person already resolved the notice by hand", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Dashboard", m);
    const { notifier, events } = spyNotifier();
    const publisher = createStatusNoticePublisher({ prisma, notifier });
    const incidentId = await openIncident(m);
    await publisher.incidentOpened(incidentId);
    const [opened] = await noticesOn(p);
    await prisma.statusPageIncidentUpdate.create({
      data: { incidentId: opened!.id, status: "RESOLVED", body: "Fixed — thanks for your patience." },
    });
    await prisma.statusPageIncident.update({
      where: { id: opened!.id },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });

    await resolveIncident(incidentId);
    expect(await publisher.incidentResolved(incidentId)).toEqual({ published: 0, resolved: 0, alreadyDone: 1 });
    const [notice] = await noticesOn(p);
    expect(notice!.updates).toHaveLength(2);
    expect(notice!.updates.filter((u) => u.automation === "RESOLVED")).toHaveLength(0);
    expect(events.map((e) => e.phase)).toEqual(["opened"]);
  });

  it("leaves a notice a person reopened after the automatic resolution open on a replayed recovery", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Login", m);
    const publisher = createStatusNoticePublisher({ prisma });
    const incidentId = await openIncident(m);
    await publisher.incidentOpened(incidentId);
    await resolveIncident(incidentId);
    await publisher.incidentResolved(incidentId);
    const [resolved] = await noticesOn(p);
    // Reopened by hand (addIncidentUpdate with a non-resolved status).
    await prisma.statusPageIncidentUpdate.create({
      data: { incidentId: resolved!.id, status: "MONITORING", body: "Still seeing errors for some users." },
    });
    await prisma.statusPageIncident.update({
      where: { id: resolved!.id },
      data: { status: "MONITORING", resolvedAt: null },
    });

    // The recovery event is delivered again (retry).
    const replay = await publisher.incidentResolved(incidentId);
    expect(replay.resolved).toBe(0);
    const [notice] = await noticesOn(p);
    expect(notice!.status).toBe("MONITORING");
    expect(notice!.resolvedAt).toBeNull();
    expect(notice!.updates.filter((u) => u.automation === "RESOLVED")).toHaveLength(1);
  });

  it("publishes nothing for an incident that is already over", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Exports", m);
    const incidentId = await openIncident(m);
    await resolveIncident(incidentId);
    const result = await createStatusNoticePublisher({ prisma }).incidentOpened(incidentId);
    expect(result.published).toBe(0);
    expect(await noticesOn(p)).toHaveLength(0);
  });

  it("resolves its own notice when the recovery committed while it was publishing", async () => {
    // The recovery's resolver ran between the opener's read and its insert,
    // so it found nothing to resolve. The opener must notice and resolve.
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Webhooks", m);
    const incidentId = await openIncident(m);
    const delegate = prisma.statusPageIncident;
    const create = async (args: Parameters<typeof delegate.create>[0]) => {
      await resolveIncident(incidentId); // the recovery commits first
      return delegate.create(args);
    };
    // Everything else is the real client, called on itself (not the proxy).
    const bound = (target: object, key: string | symbol) => {
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    };
    const racing = new Proxy(prisma, {
      get(target, prop) {
        if (prop !== "statusPageIncident") return bound(target, prop);
        return new Proxy(delegate, { get: (d, key) => (key === "create" ? create : bound(d, key)) });
      },
    }) as PrismaClient;

    const result = await createStatusNoticePublisher({ prisma: racing }).incidentOpened(incidentId);
    expect(result).toEqual({ published: 1, resolved: 1, alreadyDone: 0 });
    const [notice] = await noticesOn(p);
    expect(notice!.status).toBe("RESOLVED");
    expect(notice!.updates.map((u) => u.automation)).toEqual(["OPENED", "RESOLVED"]);
  });

  it("publishes per opted-in page in the monitor's own organization only", async () => {
    const m = await monitor();
    const a = await page({ auto: true, name: "Acme Public" });
    const b = await page({ auto: true, name: "Acme Partners" });
    const off = await page({ auto: false });
    const deleted = await page({ auto: true, deleted: true });
    const foreign = await page({ auto: true, org: OTHER_ORG }); // links another tenant's monitor
    // Two components on one page share the monitor: one notice naming both.
    await component(a, "Checkout API", m, 0);
    await component(a, "Order history", m, 1);
    await component(b, "Partner API", m);
    await component(off, "Checkout API", m);
    await component(deleted, "Checkout API", m);
    await component(foreign, "Their API", m);
    const incidentId = await openIncident(m);

    const result = await createStatusNoticePublisher({ prisma }).incidentOpened(incidentId);
    expect(result.published).toBe(2);
    expect((await noticesOn(a)).map((n) => n.title)).toEqual(["Service disruption: Checkout API and Order history"]);
    expect((await noticesOn(b)).map((n) => n.title)).toEqual(["Service disruption: Partner API"]);
    for (const none of [off, deleted, foreign]) expect(await noticesOn(none)).toHaveLength(0);
  });
});

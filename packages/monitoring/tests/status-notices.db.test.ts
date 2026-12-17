import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  FLAPPING_SUPPRESSED,
  STATUS_NOTICE_RECONCILE_GRACE_MS,
  autoNoticeCopy,
  createStatusNoticePublisher,
  createStatusNoticeReconciler,
  processCheckResult,
  toSnapshot,
  type MonitorRow,
  type PipelineLogger,
  type ProbeOutcome,
  type StatusNoticeEvent,
  type StatusNoticeNotifier,
  type StatusNoticePublisher,
  type StatusNoticeReconcileResult,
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
  const orgs = [ORG, OTHER_ORG];

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    for (const id of orgs) {
      await prisma.organization.create({ data: { id, name: id, slug: id.replace(/_/g, "-") } });
    }
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  /** A fresh organization, so a reconciliation pass scoped to it sees only this test's notices. */
  async function org(): Promise<string> {
    const id = `${RUN}_o${++seq}`;
    await prisma.organization.create({ data: { id, name: id, slug: id.replace(/_/g, "-") } });
    orgs.push(id);
    return id;
  }

  async function monitor(org = ORG, health: "PENDING" | "UP" = "PENDING"): Promise<string> {
    const m = await prisma.monitor.create({
      data: { organizationId: org, name: MONITOR_NAME, type: "HTTP", url: MONITOR_URL, health },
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

  async function resolveIncident(id: string, at = new Date()) {
    await prisma.incident.update({ where: { id }, data: { status: "RESOLVED", resolvedAt: at } });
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

  it("asked again once the notice exists, attempts no insert (reads only)", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Search", m);
    const { notifier, events } = spyNotifier();
    const publisher = createStatusNoticePublisher({ prisma, notifier });
    const incidentId = await openIncident(m);
    expect(await publisher.incidentOpened(incidentId)).toEqual({ published: 1, resolved: 0, alreadyDone: 0 });

    // From here on, count every insert attempted on the page's notices. A
    // repeated call that tried one would lose on the unique index each time:
    // a rolled-back insert and an error in the database's log per check.
    const counter = `${RUN}_ins${++seq}`;
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE ${counter}_seq`);
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${counter}_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW."statusPageId" = '${p}'::uuid THEN
          PERFORM nextval('${counter}_seq');
        END IF;
        RETURN NEW;
      END
      $fn$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${counter}_trg BEFORE INSERT ON "status_page_incidents" FOR EACH ROW EXECUTE FUNCTION ${counter}_fn()`,
    );
    try {
      for (let i = 0; i < 3; i++) {
        expect(await publisher.incidentOpened(incidentId)).toEqual({ published: 0, resolved: 0, alreadyDone: 1 });
      }
      const [counted] = await prisma.$queryRawUnsafe<Array<{ attempts: bigint }>>(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS attempts FROM ${counter}_seq`,
      );
      expect(Number(counted!.attempts)).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${counter}_trg ON "status_page_incidents"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${counter}_fn()`);
      await prisma.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${counter}_seq`);
    }
    expect(await noticesOn(p)).toHaveLength(1);
    expect(events.filter((e) => e.phase === "opened")).toHaveLength(1);
  });

  it("publishes nothing, however often asked, for an incident opened while its monitor was flapping", async () => {
    const m = await monitor();
    const p = await page({ auto: true });
    await component(p, "Search", m);
    const { notifier, events } = spyNotifier();
    const publisher = createStatusNoticePublisher({ prisma, notifier });
    const incidentId = await openIncident(m);
    // What the pipeline writes with an incident it opens while the monitor flaps.
    await prisma.incidentEvent.create({
      data: { incidentId, type: "STATUS_CHANGED", message: "Flapping detected — alert suppressed.", metadata: { ...FLAPPING_SUPPRESSED } },
    });

    for (let i = 0; i < 3; i++) {
      expect(await publisher.incidentOpened(incidentId)).toEqual({ published: 0, resolved: 0, alreadyDone: 0 });
    }
    expect(await noticesOn(p)).toEqual([]);
    expect(events).toEqual([]);
  });

  /*
   * Every check that finds the monitor still down asks monitorStillDown, so
   * what it costs is paid on every check of every outage. It must cost one read
   * when nothing is missing, and still publish what is.
   */
  describe("a check that finds the monitor still down", () => {
    /**
     * The client, recording each model call made through it
     * ("incident.findFirst"). The reads counted here select columns only, so
     * each call is one SQL statement.
     */
    function counting(): { client: PrismaClient; queries: string[] } {
      const queries: string[] = [];
      const bound = (target: object, key: string | symbol) => {
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      };
      const client = new Proxy(prisma, {
        get(target, model) {
          const delegate = bound(target, model);
          if (typeof model !== "string" || model.startsWith("$") || typeof delegate !== "object" || delegate === null) {
            return delegate;
          }
          return new Proxy(delegate, {
            get(d, operation) {
              const fn = bound(d, operation);
              if (typeof fn !== "function") return fn;
              return (...args: unknown[]) => {
                queries.push(`${model}.${String(operation)}`);
                return (fn as (...a: unknown[]) => unknown)(...args);
              };
            },
          });
        },
      }) as PrismaClient;
      return { client, queries };
    }

    const stillDown = (publisher: StatusNoticePublisher, monitorId: string) =>
      publisher.monitorStillDown({ id: monitorId, organizationId: ORG });

    it.each([
      {
        when: "no page has opted in",
        setUp: async (m: string) => {
          await component(await page({ auto: false }), "Search", m);
          await openIncident(m);
        },
      },
      {
        when: "every opted-in page has the notice",
        setUp: async (m: string) => {
          await component(await page({ auto: true }), "Search", m);
          await component(await page({ auto: true }), "Partner search", m);
          await createStatusNoticePublisher({ prisma }).incidentOpened(await openIncident(m));
        },
      },
      {
        when: "the only opted-in pages are another tenant's or deleted",
        setUp: async (m: string) => {
          await component(await page({ auto: true, org: OTHER_ORG }), "Their API", m);
          await component(await page({ auto: true, deleted: true }), "Search", m);
          await openIncident(m);
        },
      },
      {
        when: "no incident is open",
        setUp: async (m: string) => {
          await component(await page({ auto: true }), "Search", m);
          await resolveIncident(await openIncident(m));
        },
      },
    ])("makes one read and publishes nothing when $when", async ({ setUp }) => {
      const m = await monitor();
      await setUp(m);
      const { notifier, events } = spyNotifier();
      const { client, queries } = counting();
      const publisher = createStatusNoticePublisher({ prisma: client, notifier });
      for (let i = 0; i < 3; i++) {
        expect(await stillDown(publisher, m)).toEqual({ published: 0, resolved: 0, alreadyDone: 0 });
      }
      expect(queries).toEqual(Array(3).fill("incident.findFirst"));
      expect(events).toEqual([]);
    });

    it("publishes a notice the opening check failed to write, once, however often or concurrently asked", async () => {
      const m = await monitor();
      const p = await page({ auto: true });
      await component(p, "Search", m);
      const { notifier, events } = spyNotifier();
      const warnings: string[] = [];
      const logger = { info: () => undefined, warn: (_: Record<string, unknown>, message: string) => void warnings.push(message) };
      await openIncident(m); // its opening check's publish failed: no notice

      // Checks from several regions at once, each its own publisher.
      const results = await Promise.all(
        Array.from({ length: 5 }, () => stillDown(createStatusNoticePublisher({ prisma, notifier, logger }), m)),
      );
      expect(results.reduce((n, r) => n + r.published, 0)).toBe(1);
      const notices = await noticesOn(p);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.updates.map((u) => u.automation)).toEqual(["OPENED"]);
      expect(events.filter((e) => e.phase === "opened")).toHaveLength(1);
      expect(warnings).toEqual(["published an opening status notice for an outage already under way"]);

      // With the notice written, a check is back to one read.
      const { client, queries } = counting();
      expect(await stillDown(createStatusNoticePublisher({ prisma: client, notifier }), m)).toEqual({
        published: 0,
        resolved: 0,
        alreadyDone: 0,
      });
      expect(queries).toEqual(["incident.findFirst"]);
      expect(events).toHaveLength(1);
    });

    it("publishes on a page that opted in during the outage, its subscribers told once", async () => {
      const m = await monitor();
      const first = await page({ auto: true });
      const later = await page({ auto: false });
      await component(first, "Search", m);
      await component(later, "Partner search", m);
      const { notifier, events } = spyNotifier();
      await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(await openIncident(m));
      expect(events.map((e) => e.statusPageId)).toEqual([first]);

      await prisma.statusPage.update({ where: { id: later }, data: { autoIncidentNotices: true } });
      const publisher = createStatusNoticePublisher({ prisma, notifier });
      expect(await stillDown(publisher, m)).toEqual({ published: 1, resolved: 0, alreadyDone: 1 });
      expect(await stillDown(publisher, m)).toEqual({ published: 0, resolved: 0, alreadyDone: 0 });
      expect((await noticesOn(later)).map((n) => n.title)).toEqual(["Service disruption: Partner search"]);
      expect(await noticesOn(first)).toHaveLength(1);
      expect(events.map((e) => [e.statusPageId, e.phase])).toEqual([
        [first, "opened"],
        [later, "opened"],
      ]);
    });

    it("publishes nothing for an incident opened while flapping, at two reads a check", async () => {
      const m = await monitor();
      const p = await page({ auto: true });
      await component(p, "Search", m);
      const { notifier, events } = spyNotifier();
      const incidentId = await openIncident(m);
      await prisma.incidentEvent.create({
        data: { incidentId, type: "STATUS_CHANGED", message: "Flapping detected — alert suppressed.", metadata: { ...FLAPPING_SUPPRESSED } },
      });

      const { client, queries } = counting();
      const publisher = createStatusNoticePublisher({ prisma: client, notifier });
      for (let i = 0; i < 3; i++) {
        expect(await stillDown(publisher, m)).toEqual({ published: 0, resolved: 0, alreadyDone: 0 });
      }
      expect(queries).toEqual(Array(3).fill(["incident.findFirst", "incidentEvent.findFirst"]).flat());
      expect(await noticesOn(p)).toEqual([]);
      expect(events).toEqual([]);
    });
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

  /*
   * A recovery resolves its notices best-effort, right after the incident; a
   * failure is logged and the check still succeeds. A retried or later check
   * reloads a monitor that is already up, so it never resolves them again. The
   * reconciler is the durable path that completes what the recovery missed.
   */
  describe("reconciliation of a lost resolution", () => {
    const down: ProbeOutcome = {
      status: "DOWN",
      responseMs: 0,
      errorType: "connect",
      errorMessage: RAW_ERROR,
      validations: [],
      attempts: 1,
    };
    const up: ProbeOutcome = { status: "UP", statusCode: 200, responseMs: 40, validations: [], attempts: 1 };
    const NOTHING: StatusNoticeReconcileResult = { resolved: 0, alreadyDone: 0, leftToPeople: 0, failed: 0 };
    const PAST_GRACE = STATUS_NOTICE_RECONCILE_GRACE_MS + 30_000;

    /** One check through the real pipeline, reloading the monitor first as the check processor does. */
    async function check(
      monitorId: string,
      outcome: ProbeOutcome,
      statusNotices: StatusNoticePublisher,
      logger?: PipelineLogger,
    ) {
      const row = await prisma.monitor.findFirstOrThrow({ where: { id: monitorId }, include: { assertions: true } });
      return processCheckResult(prisma, toSnapshot(row as MonitorRow), outcome, {
        region: "NA_EAST",
        statusNotices,
        logger,
      });
    }

    /**
     * The real client, running `before` ahead of each transaction (`n` counts
     * them from 1). A `before` that throws fails that transaction.
     */
    function beforeEachTransaction(before: (n: number) => unknown): PrismaClient {
      let n = 0;
      return new Proxy(prisma, {
        get(target, prop) {
          if (prop === "$transaction") {
            return async (...args: unknown[]) => {
              await before(++n);
              return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as PrismaClient;
    }

    /** One pass over `org`'s pages, on a clock `aheadMs` past now (the grace period is measured on it). */
    function reconcile(org: string, aheadMs: number, notifier?: StatusNoticeNotifier) {
      return createStatusNoticeReconciler({ prisma, notifier, now: () => new Date(Date.now() + aheadMs) }).reconcile({
        organizationId: org,
      });
    }

    async function manualUpdate(
      noticeId: string,
      status: "IDENTIFIED" | "MONITORING" | "RESOLVED",
      body: string,
      at?: Date,
    ) {
      // As addIncidentUpdate does: the update row, then the notice's status.
      await prisma.statusPageIncidentUpdate.create({ data: { incidentId: noticeId, status, body, createdAt: at } });
      await prisma.statusPageIncident.update({
        where: { id: noticeId },
        data: { status, resolvedAt: status === "RESOLVED" ? new Date() : null },
      });
    }

    it("resolves the same notice exactly once after its first resolution failed, however often it runs", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const p = await page({ auto: true, org: o });
      await component(p, "Checkout API", m);
      const { notifier, events } = spyNotifier();
      const warnings: string[] = [];
      const logger: PipelineLogger = { info: () => undefined, warn: (_, message) => void warnings.push(message) };
      const publisher = createStatusNoticePublisher({ prisma, notifier, logger });

      // Outage: the pipeline opens the incident and publishes the notice.
      const outage = await check(m, down, publisher);
      expect(outage.transition).toBe("down");
      const [opened, ...others] = await noticesOn(p);
      expect(others).toHaveLength(0);
      expect(opened).toMatchObject({ status: "INVESTIGATING", sourceIncidentId: outage.incidentId });

      // Recovery: the incident resolves, but resolving its notice hits a transient database error.
      let failures = 0;
      const flaky = beforeEachTransaction((n) => {
        if (n > 1) return;
        failures++;
        throw new Error("Connection terminated unexpectedly");
      });
      const recovery = await check(m, up, createStatusNoticePublisher({ prisma: flaky, notifier, logger }), logger);
      expect(recovery.transition).toBe("recovered"); // the check itself succeeds...
      expect(failures).toBe(1);
      expect(warnings).toContain("status notice publish failed"); // ...and the failure is only logged
      const incident = await prisma.incident.findUniqueOrThrow({ where: { id: outage.incidentId! } });
      expect(incident.status).toBe("RESOLVED");

      // Nothing on the check path resolves it again: later checks (and the job's
      // retry) reload a monitor that is already up and see no transition.
      for (let i = 0; i < 3; i++) expect((await check(m, up, publisher)).transition).toBeNull();
      let [notice] = await noticesOn(p);
      expect(notice!.status).toBe("INVESTIGATING");
      expect(notice!.updates.map((u) => u.automation)).toEqual(["OPENED"]);
      expect(events.map((e) => e.phase)).toEqual(["opened"]);

      // Within the grace period the reconciler leaves it to the recovery's own attempt.
      expect(await reconcile(o, 0, notifier)).toEqual(NOTHING);

      // Past it: four passes at once resolve it once...
      const concurrent = await Promise.all(Array.from({ length: 4 }, () => reconcile(o, PAST_GRACE, notifier)));
      expect(concurrent.reduce((n, r) => n + r.resolved, 0)).toBe(1);
      expect(concurrent.reduce((n, r) => n + r.failed, 0)).toBe(0);
      [notice] = await noticesOn(p);
      const resolvedAt = notice!.resolvedAt;
      expect(resolvedAt).not.toBeNull();

      // ...and nothing that runs afterwards adds to it: more passes, a replayed recovery, more checks.
      for (let i = 0; i < 3; i++) expect(await reconcile(o, PAST_GRACE, notifier)).toEqual(NOTHING);
      expect(await publisher.incidentResolved(outage.incidentId!)).toEqual({ published: 0, resolved: 0, alreadyDone: 1 });
      for (let i = 0; i < 2; i++) await check(m, up, publisher);

      const notices = await noticesOn(p);
      expect(notices).toHaveLength(1);
      [notice] = notices;
      expect(notice!.id).toBe(opened!.id); // the same notice, never a second one
      expect(notice!.status).toBe("RESOLVED");
      expect(notice!.resolvedAt).toEqual(resolvedAt);
      expect(notice!.updates.map((u) => [u.status, u.automation])).toEqual([
        ["INVESTIGATING", "OPENED"],
        ["RESOLVED", "RESOLVED"],
      ]);
      // The words the recovery would have posted, and one email.
      expect(notice!.updates[1]!.body).toBe(autoNoticeCopy(["Checkout API"]).resolvedBody);
      expect(events.map((e) => [e.phase, e.noticeId])).toEqual([
        ["opened", opened!.id],
        ["resolved", opened!.id],
      ]);
      expectNoInternalDetails(JSON.stringify([notice!.updates.map((u) => u.body), events]));
    });

    it("leaves a notice a person resolved by hand while its automatic resolution was lost", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const p = await page({ auto: true, org: o });
      await component(p, "Dashboard", m);
      const { notifier, events } = spyNotifier();
      const incidentId = await openIncident(m, o);
      await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId);
      await resolveIncident(incidentId); // the monitor recovered; resolving its notice never happened
      const [opened] = await noticesOn(p);
      await manualUpdate(opened!.id, "RESOLVED", "Fixed — thanks for your patience.");

      for (let i = 0; i < 2; i++) expect(await reconcile(o, PAST_GRACE, notifier)).toEqual(NOTHING);
      const [notice] = await noticesOn(p);
      expect(notice!.status).toBe("RESOLVED");
      expect(notice!.updates.map((u) => [u.status, u.automation])).toEqual([
        ["INVESTIGATING", "OPENED"],
        ["RESOLVED", null],
      ]);
      expect(events.map((e) => e.phase)).toEqual(["opened"]);
    });

    it("leaves a notice a person resolves by hand while a pass is running", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const p = await page({ auto: true, org: o });
      await component(p, "Billing", m);
      const { notifier, events } = spyNotifier();
      const incidentId = await openIncident(m, o);
      await createStatusNoticePublisher({ prisma, notifier }).incidentOpened(incidentId);
      await resolveIncident(incidentId); // the monitor recovered; resolving its notice never happened
      const [opened] = await noticesOn(p);
      // The person's resolution lands after the pass read its candidates, right before it claims one.
      const racing = beforeEachTransaction(() =>
        manualUpdate(opened!.id, "RESOLVED", "Fixed — thanks for your patience."),
      );

      const result = await createStatusNoticeReconciler({
        prisma: racing,
        notifier,
        now: () => new Date(Date.now() + PAST_GRACE),
      }).reconcile({ organizationId: o });
      expect(result).toEqual({ ...NOTHING, alreadyDone: 1 });
      const [notice] = await noticesOn(p);
      expect(notice!.updates.map((u) => [u.status, u.automation])).toEqual([
        ["INVESTIGATING", "OPENED"],
        ["RESOLVED", null],
      ]);
      expect(events.map((e) => e.phase)).toEqual(["opened"]); // no second "resolved" email
    });

    it("leaves a notice a person reopened after its automatic resolution, and manual notices, on every pass", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const p = await page({ auto: true, org: o });
      await component(p, "Login", m);
      const publisher = createStatusNoticePublisher({ prisma });
      const incidentId = await openIncident(m, o);
      await publisher.incidentOpened(incidentId);
      await resolveIncident(incidentId);
      await publisher.incidentResolved(incidentId);
      const [resolved] = await noticesOn(p);
      await manualUpdate(resolved!.id, "MONITORING", "Still seeing errors for some users.");
      // A notice a person published by hand, still open: not automation's to resolve.
      const manual = await prisma.statusPageIncident.create({
        data: { statusPageId: p, title: "Scheduled database upgrade", status: "MONITORING", impact: "MINOR" },
        select: { id: true },
      });

      for (let i = 0; i < 3; i++) expect(await reconcile(o, PAST_GRACE)).toEqual(NOTHING);
      const notices = await noticesOn(p);
      const reopened = notices.find((n) => n.id === resolved!.id)!;
      expect(reopened.status).toBe("MONITORING");
      expect(reopened.resolvedAt).toBeNull();
      expect(reopened.updates.filter((u) => u.automation === "RESOLVED")).toHaveLength(1);
      expect(notices.find((n) => n.id === manual.id)).toMatchObject({ status: "MONITORING", resolvedAt: null });
    });

    it("appends after a person's updates from the outage, but leaves a notice a person wrote on after it", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const during = await page({ auto: true, org: o, name: "Acme Public" });
      const after = await page({ auto: true, org: o, name: "Acme Partners" });
      await component(during, "Checkout API", m);
      await component(after, "Partner API", m);
      const incidentId = await openIncident(m, o);
      await createStatusNoticePublisher({ prisma }).incidentOpened(incidentId);
      const [a] = await noticesOn(during);
      const [b] = await noticesOn(after);
      // Explicit, well-separated times: the rule must not depend on clocks.
      const t = Date.now();
      await manualUpdate(a!.id, "IDENTIFIED", "We have identified a faulty deploy.", new Date(t + 2_000)); // during
      await resolveIncident(incidentId, new Date(t + 5_000)); // recovered; both resolutions lost
      const watching = "Recovered for most users; watching error rates.";
      await manualUpdate(b!.id, "MONITORING", watching, new Date(t + 8_000)); // after

      expect(await reconcile(o, PAST_GRACE)).toEqual({ resolved: 1, alreadyDone: 0, leftToPeople: 1, failed: 0 });
      const [na] = await noticesOn(during);
      expect(na!.updates.map((u) => [u.status, u.automation])).toEqual([
        ["INVESTIGATING", "OPENED"],
        ["IDENTIFIED", null],
        ["RESOLVED", "RESOLVED"],
      ]);
      const [nb] = await noticesOn(after);
      expect(nb!.status).toBe("MONITORING");
      expect(nb!.updates.map((u) => u.automation)).toEqual(["OPENED", null]);
      // It stays theirs on every later pass.
      expect(await reconcile(o, PAST_GRACE)).toEqual({ ...NOTHING, leftToPeople: 1 });
    });

    it("works through its candidates a page at a time, newest first, past the ones it leaves, up to its bound", async () => {
      const o = await org();
      const { notifier, events } = spyNotifier();
      const publisher = createStatusNoticePublisher({ prisma, notifier });
      const notices: string[] = [];
      for (const name of ["Checkout API", "Search", "Login", "Partner API"]) {
        const m = await monitor(o, "UP");
        const p = await page({ auto: true, org: o });
        await component(p, name, m);
        const incidentId = await openIncident(m, o);
        await publisher.incidentOpened(incidentId);
        await resolveIncident(incidentId); // each recovery's own resolution lost
        notices.push((await noticesOn(p))[0]!.id);
      }
      // A person took the newest over after its recovery: every pass meets it first and must step past it.
      const watching = "Recovered for most users; watching error rates.";
      await manualUpdate(notices[3]!, "MONITORING", watching, new Date(Date.now() + 1_000));
      const pass = (maxPages: number) =>
        createStatusNoticeReconciler({
          prisma,
          notifier,
          pageSize: 1,
          maxPages,
          now: () => new Date(Date.now() + PAST_GRACE),
        }).reconcile({ organizationId: o });
      const resolvedIds = () => events.filter((e) => e.phase === "resolved").map((e) => e.noticeId);

      expect(await pass(3)).toEqual({ ...NOTHING, resolved: 2, leftToPeople: 1 }); // bound: 3 pages of 1
      expect(resolvedIds()).toEqual([notices[2], notices[1]]);
      expect(await pass(10)).toEqual({ ...NOTHING, resolved: 1, leftToPeople: 1 }); // the rest, next pass
      expect(await pass(10)).toEqual({ ...NOTHING, leftToPeople: 1 });
      expect(resolvedIds()).toEqual([notices[2], notices[1], notices[0]]);
    });

    it("waits for the monitor to be up: an incident closed by hand mid-outage resolves its notice on recovery", async () => {
      const o = await org();
      const m = await monitor(o, "UP");
      const p = await page({ auto: true, org: o });
      await component(p, "Search", m);
      const { notifier, events } = spyNotifier();
      const publisher = createStatusNoticePublisher({ prisma, notifier });
      const outage = await check(m, down, publisher);
      // A person closes the monitor incident in the dashboard while it is still failing.
      await prisma.incident.update({
        where: { id: outage.incidentId! },
        data: { status: "RESOLVED", resolvedAt: new Date(), fingerprint: null },
      });

      // Still down: a "restored" notice would contradict the component, so it stays.
      expect(await reconcile(o, PAST_GRACE, notifier)).toEqual(NOTHING);
      // The monitor recovers, but the pipeline finds no open incident and resolves nothing itself.
      expect((await check(m, up, publisher)).transition).toBeNull();
      expect((await noticesOn(p))[0]!.status).toBe("INVESTIGATING");

      expect(await reconcile(o, PAST_GRACE, notifier)).toEqual({ ...NOTHING, resolved: 1 });
      const [notice] = await noticesOn(p);
      expect(notice!.status).toBe("RESOLVED");
      expect(events.map((e) => e.phase)).toEqual(["opened", "resolved"]);
    });
  });
});

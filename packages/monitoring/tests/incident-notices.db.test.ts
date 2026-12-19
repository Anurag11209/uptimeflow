import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import type { EmailJob, EmailQueue } from "@backend-uptime/notifications";
import {
  FLAP_THRESHOLD,
  STATUS_NOTICE_RECONCILE_GRACE_MS,
  createAlertDispatcher,
  createCheckProcessor,
  createStatusNoticeEmailNotifier,
  createStatusNoticePublisher,
  createStatusNoticeReconciler,
  DEFAULT_REGION,
  type AlertJobData,
  type CheckJobData,
  type CheckJobResult,
  type ProbeSignal,
  type StatusNoticeReconcileResult,
} from "../src/index.js";

/**
 * An incident and its automatic status notice together, on PostgreSQL, with
 * the incident's resolve and the notice's publishing failing independently.
 *
 * The check pipeline keeps a monitor's health and its incident in one
 * transaction under the monitor's row lock, and notifies only after the
 * commit, from the check that changed the incident. Automatic notices are
 * published after that commit, best-effort, so a later check must be able to
 * finish an opening notice whose publish failed, though by then the monitor
 * is already down and its incident already exists; a lost resolution is
 * finished by the reconciler. Here the parts run together:
 *   - later checks recover from each failure, and the next outage gets a
 *     fresh incident and a fresh notice;
 *   - repeated and concurrent checks queue no second notice, page or email.
 *
 * Checks run through the worker's check processor, the real alert dispatcher,
 * the real notice publisher with its real subscriber-email notifier, and the
 * real reconciler. Only the probe and Redis are stand-ins: the alert and email
 * queues are in-memory recorders local to each test, so nothing is delivered.
 * Postgres injects the failures itself, through triggers scoped to the
 * monitor or the page under test. A BullMQ retry is the processor called
 * again with the same job.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide. Also used in
// trigger names, so letters, digits and underscores only.
const RUN = `ntcdb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG_ID = `${RUN}_org`;

const HEALTHY: ProbeSignal = { reachable: true, responseMs: 42, statusCode: 200 };
const OUTAGE: ProbeSignal = {
  reachable: false,
  responseMs: 0,
  errorType: "connect",
  errorMessage: "connect ECONNREFUSED 203.0.113.10:443",
};
const INJECTED = /injected failure/;
const SUBSCRIBERS = ["ana@acme.test", "bo@acme.test"];
/** A reconciliation pass on a clock this far ahead is past the grace period. */
const PAST_GRACE = STATUS_NOTICE_RECONCILE_GRACE_MS + 30_000;
const NOTHING: StatusNoticeReconcileResult = { resolved: 0, alreadyDone: 0, leftToPeople: 0, failed: 0 };

type Fault = "incident-resolve" | "notice-open" | "notice-resolve";

// Each test runs dozens of real checks, some of them concurrently: about 1s
// alone, close to vitest's 5s default under a full parallel run.
describeDb("incidents and their automatic notices under independent failures (PostgreSQL)", { timeout: 30_000 }, () => {
  let prisma: PrismaClient;
  let seq = 0;
  let monitorId: string;
  let channelId: string;
  let pageId: string;
  /** Every job handed to the alert and email queues during the test. */
  let alertJobs: AlertJobData[];
  let emails: Array<{ template: string; to: string; jobId: string | undefined }>;
  /** Every warning any worker logged. */
  let warnings: string[];
  let workers: Array<{ stop(): Promise<void> }>;
  let faults: Array<{ name: string; table: string }>;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    await prisma.organization.create({
      data: { id: ORG_ID, name: ORG_ID, slug: ORG_ID.replace(/_/g, "-") },
    });
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: ORG_ID } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  /** An opted-in page showing the monitor as one component, with active subscribers. */
  async function createPage(opts: { auto: boolean; name: string }): Promise<string> {
    seq++;
    const page = await prisma.statusPage.create({
      data: {
        organizationId: ORG_ID,
        slug: `${RUN}-p${seq}`.replace(/_/g, "-"),
        name: opts.name,
        autoIncidentNotices: opts.auto,
      },
      select: { id: true },
    });
    await prisma.statusPageComponent.create({ data: { statusPageId: page.id, name: "Checkout", monitorId } });
    for (const email of SUBSCRIBERS) {
      await prisma.statusPageSubscriber.create({
        data: { statusPageId: page.id, email, status: "ACTIVE", unsubscribeToken: `${RUN}-${seq}-${email}` },
      });
    }
    return page.id;
  }

  beforeEach(async () => {
    const monitor = await prisma.monitor.create({
      data: {
        organizationId: ORG_ID,
        name: "Checkout API",
        type: "HTTP",
        url: "https://checkout.acme.test/health",
        retries: 0, // one probe call per check
        failureThreshold: 1,
        successThreshold: 1,
      },
      select: { id: true },
    });
    monitorId = monitor.id;
    const channel = await prisma.alertChannel.create({
      data: { organizationId: ORG_ID, type: "EMAIL", name: "On-call email", config: { email: "oncall@acme.test" } },
      select: { id: true },
    });
    channelId = channel.id;
    await prisma.monitorChannel.create({ data: { monitorId, channelId } });
    pageId = await createPage({ auto: true, name: "Acme Status" });
    alertJobs = [];
    emails = [];
    warnings = [];
    workers = [];
    faults = [];
  });

  afterEach(async () => {
    for (const { name, table } of faults) {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name}_trg ON "${table}"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}_fn()`);
      await prisma.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${name}_seq`);
    }
    await Promise.all(workers.map((w) => w.stop()));
  });

  /**
   * A check worker: its own Prisma client (its own connection pool), the real
   * processor, dispatcher, publisher, email notifier and reconciler, recording
   * into this test's queues.
   */
  function startWorker() {
    const client = createPrisma({ databaseUrl: DATABASE_URL! });
    const logger = {
      info: () => undefined,
      warn: (_: Record<string, unknown>, message: string) => void warnings.push(message),
      error: (_: Record<string, unknown>, message: string) => void warnings.push(message),
    };
    const alerts = createAlertDispatcher({
      prisma: client,
      queue: { add: async (_name, data) => void alertJobs.push(data) },
    });
    const emailQueue = {
      add: async (name: string, data: EmailJob, opts?: { jobId?: string }) => {
        emails.push({ template: name, to: data.to, jobId: opts?.jobId });
        return { id: opts?.jobId };
      },
    } as unknown as EmailQueue;
    const notifier = createStatusNoticeEmailNotifier({ prisma: client, emailQueue, webUrl: "https://status.acme.test" });
    const statusNotices = createStatusNoticePublisher({ prisma: client, notifier, logger });
    const processCheck = (signal: ProbeSignal) =>
      createCheckProcessor({ prisma: client, probes: { HTTP: async () => signal }, alerts, statusNotices, logger });
    const job = { data: { monitorId, organizationId: ORG_ID, region: DEFAULT_REGION } satisfies CheckJobData };
    const worker = {
      /** One run of the check job, with the probe seeing `signal`. */
      check(signal: ProbeSignal): Promise<CheckJobResult> {
        const run = processCheck(signal);
        return run(job as Parameters<typeof run>[0]);
      },
      /** One reconciliation pass over this test's organization, on a clock `aheadMs` past now. */
      reconcile(aheadMs: number): Promise<StatusNoticeReconcileResult> {
        return createStatusNoticeReconciler({
          prisma: client,
          notifier,
          logger,
          now: () => new Date(Date.now() + aheadMs),
        }).reconcile({ organizationId: ORG_ID });
      },
      stop: () => client.$disconnect(),
    };
    workers.push(worker);
    return worker;
  }

  /**
   * Make Postgres refuse the next `times` writes of one kind, as a dropped
   * connection or a failover would. A sequence counts them because, unlike a
   * row, it is not rolled back with the transaction that failed.
   *   incident-resolve: the update marking the monitor's incident RESOLVED
   *   notice-open:      the insert of an automatic notice on the page
   *   notice-resolve:   the update marking a notice on the page RESOLVED
   */
  async function injectFailures(on: Fault, times: number): Promise<void> {
    const name = `${RUN}_f${faults.length}`;
    const spec = {
      "incident-resolve": {
        table: "incidents",
        event: "UPDATE",
        when: `NEW."monitorId" = '${monitorId}'::uuid AND NEW."status" = 'RESOLVED' AND OLD."status" <> 'RESOLVED'`,
      },
      "notice-open": {
        table: "status_page_incidents",
        event: "INSERT",
        when: `NEW."statusPageId" = '${pageId}'::uuid AND NEW."sourceIncidentId" IS NOT NULL`,
      },
      "notice-resolve": {
        table: "status_page_incidents",
        event: "UPDATE",
        when: `NEW."statusPageId" = '${pageId}'::uuid AND NEW."status" = 'RESOLVED' AND OLD."status" <> 'RESOLVED'`,
      },
    }[on];
    faults.push({ name, table: spec.table });
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE ${name}_seq`);
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF ${spec.when} THEN
          IF nextval('${name}_seq') <= ${times} THEN
            RAISE EXCEPTION 'injected failure writing %', TG_TABLE_NAME;
          END IF;
        END IF;
        RETURN NEW;
      END
      $fn$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${name}_trg BEFORE ${spec.event} ON "${spec.table}" FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`,
    );
  }

  /** What is stored for the monitor and the page under test, and what was queued to anyone. */
  async function observed(page = pageId) {
    const [monitor, incidents, notices, deliveries] = await Promise.all([
      prisma.monitor.findUniqueOrThrow({ where: { id: monitorId }, select: { health: true } }),
      prisma.incident.findMany({
        where: { monitorId },
        orderBy: { startedAt: "asc" },
        select: { id: true, status: true, fingerprint: true },
      }),
      prisma.statusPageIncident.findMany({
        where: { statusPageId: page },
        orderBy: { createdAt: "asc" },
        select: {
          sourceIncidentId: true,
          status: true,
          updates: { orderBy: { createdAt: "asc" }, select: { status: true, automation: true } },
        },
      }),
      prisma.notificationDelivery.count({ where: { channelId } }),
    ]);
    const alerted = (kind: string) => alertJobs.filter((j) => j.kind === kind).map((j) => j.incidentId);
    const emailed = (template: string) => emails.filter((e) => e.template === template).map((e) => e.to).sort();
    return {
      health: monitor.health,
      incidents,
      notices: notices.map((n) => ({
        incidentId: n.sourceIncidentId,
        status: n.status,
        updates: n.updates.map((u) => `${u.status}/${u.automation ?? "person"}`),
      })),
      openedAlerts: alerted("opened"),
      resolvedAlerts: alerted("resolved"),
      deliveries,
      openedEmails: emailed("status_incident_opened"),
      resolvedEmails: emailed("status_incident_resolved"),
      /** Email jobs queued twice under one job id (BullMQ would drop them; none should be tried). */
      repeatedEmailJobIds: emails.length - new Set(emails.map((e) => e.jobId)).size,
    };
  }

  /** Each subscriber, once per notice. */
  const toEverySubscriber = (notices: number) => SUBSCRIBERS.flatMap((s) => Array<string>(notices).fill(s)).sort();
  const OPEN_NOTICE = ["INVESTIGATING/OPENED"];
  const RESOLVED_NOTICE = ["INVESTIGATING/OPENED", "RESOLVED/RESOLVED"];

  /**
   * The next outage opens exactly one new incident, pages once, and gets a
   * notice of its own, its subscribers told once.
   */
  async function expectFreshOutage(worker: ReturnType<typeof startWorker>, earlier: string[]): Promise<string> {
    const before = await observed();
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    expect((await worker.check(OUTAGE)).transition).toBeNull(); // still down: no second incident
    const s = await observed();
    expect(s.health).toBe("DOWN");
    expect(s.incidents.map((i) => i.id).slice(0, earlier.length)).toEqual(earlier);
    expect(s.incidents).toHaveLength(earlier.length + 1);
    const next = s.incidents.at(-1)!;
    expect(next).toMatchObject({ status: "OPEN", fingerprint: `${monitorId}:down` });
    expect(s.openedAlerts).toEqual([...before.openedAlerts, next.id]);
    expect(s.notices).toHaveLength(before.notices.length + 1);
    expect(s.notices.at(-1)).toEqual({ incidentId: next.id, status: "INVESTIGATING", updates: OPEN_NOTICE });
    expect(s.openedEmails).toEqual([...before.openedEmails, ...SUBSCRIBERS].sort());
    expect(s.repeatedEmailJobIds).toBe(0);
    return next.id;
  }

  it("an opening notice whose publish failed is written by the next check, the monitor already down and its incident open", async () => {
    const worker = startWorker();
    expect((await worker.check(HEALTHY)).transition).toBeNull();

    // The check that opens the incident pages the on-call, then fails to publish.
    await injectFailures("notice-open", 1);
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    let s = await observed();
    const [incident] = s.incidents;
    expect(s.health).toBe("DOWN");
    expect(s.incidents).toMatchObject([{ status: "OPEN", fingerprint: `${monitorId}:down` }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.notices).toEqual([]);
    expect(s.openedEmails).toEqual([]);
    expect(warnings).toContain("status notice publish failed");

    // The next check: no transition, no second incident, no second page; the notice is written.
    expect((await worker.check(OUTAGE)).transition).toBeNull();
    s = await observed();
    expect(s.incidents.map((i) => i.id)).toEqual([incident!.id]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));
    expect(warnings).toContain("published an opening status notice for an outage already under way");

    // Checks that follow, one at a time and several at once, add nothing.
    const other = startWorker();
    for (let i = 0; i < 3; i++) expect((await worker.check(OUTAGE)).transition).toBeNull();
    const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => [worker, other][i % 2]!.check(OUTAGE)));
    expect(burst.map((r) => r.transition)).toEqual(Array(6).fill(null));
    s = await observed();
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.deliveries).toBe(1);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));

    // Recovery resolves the incident and that same notice, once.
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    expect((await worker.check(HEALTHY)).transition).toBeNull();
    s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));

    await expectFreshOutage(worker, [incident!.id]);
    expect((await observed()).deliveries).toBe(3); // opened, resolved, opened
  });

  it("an incident whose resolve failed is resolved with its notice by the job's retry, and the next outage starts afresh", async () => {
    const worker = startWorker();
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    const [incident] = (await observed()).incidents;

    // Attempt 1 of the recovery job: the resolve write fails, so nothing of it
    // sticks — not the health, not the incident, not the notice.
    await injectFailures("incident-resolve", 1);
    await expect(worker.check(HEALTHY)).rejects.toThrow(INJECTED);
    let s = await observed();
    expect(s.health).toBe("DOWN");
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "OPEN" }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.resolvedAlerts).toEqual([]);
    expect(s.resolvedEmails).toEqual([]);

    // Attempt 2, BullMQ's retry of the same job.
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    for (let i = 0; i < 3; i++) expect((await worker.check(HEALTHY)).transition).toBeNull();
    s = await observed();
    expect(s.health).toBe("UP");
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(await worker.reconcile(PAST_GRACE)).toEqual(NOTHING);

    await expectFreshOutage(worker, [incident!.id]);
  });

  it("a notice whose resolution failed at the recovery is resolved once by reconciliation, and the next outage gets its own", async () => {
    const worker = startWorker();
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    const [incident] = (await observed()).incidents;

    // The recovery resolves the incident and pages; resolving the notice fails.
    await injectFailures("notice-resolve", 1);
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    expect(warnings).toContain("status notice publish failed");
    for (let i = 0; i < 3; i++) expect((await worker.check(HEALTHY)).transition).toBeNull();
    let s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.resolvedEmails).toEqual([]);

    // Within the grace period the reconciler leaves it; past it, passes at once resolve it once.
    expect(await worker.reconcile(0)).toEqual(NOTHING);
    const other = startWorker();
    const passes = await Promise.all(Array.from({ length: 4 }, (_, i) => [worker, other][i % 2]!.reconcile(PAST_GRACE)));
    expect(passes.reduce((n, r) => n + r.resolved, 0)).toBe(1);
    expect(passes.reduce((n, r) => n + r.failed, 0)).toBe(0);
    expect(await worker.reconcile(PAST_GRACE)).toEqual(NOTHING);
    s = await observed();
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(s.resolvedAlerts).toEqual([incident!.id]);

    await expectFreshOutage(worker, [incident!.id]);
  });

  it("the opening publish and the notice's resolution both failing in one outage: each is finished once", async () => {
    const worker = startWorker();
    await injectFailures("notice-open", 1);
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    expect((await worker.check(OUTAGE)).transition).toBeNull(); // writes the notice
    const [incident] = (await observed()).incidents;

    await injectFailures("notice-resolve", 1);
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    expect((await worker.reconcile(PAST_GRACE)).resolved).toBe(1);
    for (let i = 0; i < 2; i++) {
      expect((await worker.check(HEALTHY)).transition).toBeNull();
      expect(await worker.reconcile(PAST_GRACE)).toEqual(NOTHING);
    }

    const s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.deliveries).toBe(2);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(s.repeatedEmailJobIds).toBe(0);

    await expectFreshOutage(worker, [incident!.id]);
  });

  it("all three failing in one outage, one after another: each part is finished once", async () => {
    const worker = startWorker();
    await injectFailures("notice-open", 1);
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    expect((await worker.check(OUTAGE)).transition).toBeNull(); // writes the notice
    const [incident] = (await observed()).incidents;

    await injectFailures("incident-resolve", 1);
    await expect(worker.check(HEALTHY)).rejects.toThrow(INJECTED);
    await injectFailures("notice-resolve", 1);
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    expect((await worker.reconcile(PAST_GRACE)).resolved).toBe(1);
    for (let i = 0; i < 2; i++) {
      expect((await worker.check(HEALTHY)).transition).toBeNull();
      expect(await worker.reconcile(PAST_GRACE)).toEqual(NOTHING);
    }

    const s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.deliveries).toBe(2);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(s.repeatedEmailJobIds).toBe(0);

    await expectFreshOutage(worker, [incident!.id]);
  });

  it("concurrent checks open one incident with one notice and one page, even when the first publish fails", async () => {
    const pool = [startWorker(), startWorker(), startWorker()];
    expect((await pool[0]!.check(HEALTHY)).transition).toBeNull();

    // Six checks of the outage at once; the first attempt to write the notice fails.
    await injectFailures("notice-open", 1);
    const downs = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(OUTAGE)));
    expect(downs.filter((r) => r.transition === "down")).toHaveLength(1);
    expect((await observed()).notices.length).toBeLessThanOrEqual(1);
    // However the burst interleaved, the checks that find the outage still
    // going, six at once, leave exactly one notice.
    const more = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(OUTAGE)));
    expect(more.map((r) => r.transition)).toEqual(Array(6).fill(null));
    let s = await observed();
    expect(s.incidents).toHaveLength(1);
    const [incident] = s.incidents;
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.deliveries).toBe(1);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));

    // The recovery, then healthy checks at once: nothing more is resolved or sent.
    expect((await pool[0]!.check(HEALTHY)).transition).toBe("recovered");
    const again = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(HEALTHY)));
    expect(again.map((r) => r.transition)).toEqual(Array(6).fill(null));
    s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(await pool[2]!.reconcile(PAST_GRACE)).toEqual(NOTHING);

    // The next outage, seen by several checks at once: one incident, one notice, one page.
    const next = await Promise.all(Array.from({ length: 4 }, (_, i) => pool[i % 3]!.check(OUTAGE)));
    expect(next.filter((r) => r.transition === "down")).toHaveLength(1);
    s = await observed();
    expect(s.incidents).toHaveLength(2);
    const second = s.incidents[1]!;
    expect(second).toMatchObject({ status: "OPEN", fingerprint: `${monitorId}:down` });
    expect(s.notices).toEqual([
      { incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE },
      { incidentId: second.id, status: "INVESTIGATING", updates: OPEN_NOTICE },
    ]);
    expect(s.openedAlerts).toEqual([incident!.id, second.id]);
    expect(s.deliveries).toBe(3);
    expect(s.openedEmails).toEqual(toEverySubscriber(2));
    expect(s.repeatedEmailJobIds).toBe(0);
  });

  it("concurrent checks open one incident with one notice and one page, even when the first publish fails, and recover once", async () => {
    const pool = [startWorker(), startWorker(), startWorker()];
    expect((await pool[0]!.check(HEALTHY)).transition).toBeNull();

    // Six checks of the outage at once; the first attempt to write the notice fails.
    await injectFailures("notice-open", 1);
    const downs = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(OUTAGE)));
    expect(downs.filter((r) => r.transition === "down")).toHaveLength(1);
    expect((await observed()).notices.length).toBeLessThanOrEqual(1);
    // However the burst interleaved, the next check leaves exactly one notice.
    expect((await pool[1]!.check(OUTAGE)).transition).toBeNull();
    let s = await observed();
    expect(s.incidents).toHaveLength(1);
    const [incident] = s.incidents;
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.openedAlerts).toEqual([incident!.id]);
    expect(s.deliveries).toBe(1);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));

    // Six recovery checks at once, then a second round: one resolution of each.
    const ups = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(HEALTHY)));
    expect(ups.filter((r) => r.transition === "recovered")).toHaveLength(1);
    const again = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 3]!.check(HEALTHY)));
    expect(again.map((r) => r.transition)).toEqual(Array(6).fill(null));
    s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.notices).toEqual([{ incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedEmails).toEqual(toEverySubscriber(1));
    expect(await pool[2]!.reconcile(PAST_GRACE)).toEqual(NOTHING);

    // The next outage, seen by several checks at once: one incident, one notice, one page.
    const next = await Promise.all(Array.from({ length: 4 }, (_, i) => pool[i % 3]!.check(OUTAGE)));
    expect(next.filter((r) => r.transition === "down")).toHaveLength(1);
    s = await observed();
    expect(s.incidents).toHaveLength(2);
    const second = s.incidents[1]!;
    expect(second).toMatchObject({ status: "OPEN", fingerprint: `${monitorId}:down` });
    expect(s.notices).toEqual([
      { incidentId: incident!.id, status: "RESOLVED", updates: RESOLVED_NOTICE },
      { incidentId: second.id, status: "INVESTIGATING", updates: OPEN_NOTICE },
    ]);
    expect(s.openedAlerts).toEqual([incident!.id, second.id]);
    expect(s.deliveries).toBe(3);
    expect(s.openedEmails).toEqual(toEverySubscriber(2));
    expect(s.repeatedEmailJobIds).toBe(0);
  });

  it("an incident opened while the monitor flaps gets no notice, however many checks find it still down", async () => {
    const worker = startWorker();
    for (let i = 0; i < FLAP_THRESHOLD; i++) {
      expect((await worker.check(OUTAGE)).transition).toBe("down");
      expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    }
    const r = await worker.check(OUTAGE); // the incident that makes it flapping
    expect(r.transition).toBe("down");
    for (let i = 0; i < 3; i++) expect((await worker.check(OUTAGE)).transition).toBeNull();

    const s = await observed();
    expect(s.incidents).toHaveLength(FLAP_THRESHOLD + 1);
    const flapped = s.incidents.at(-1)!;
    expect(s.notices).toHaveLength(FLAP_THRESHOLD);
    expect(s.notices.map((n) => n.incidentId)).not.toContain(flapped.id);
    expect(s.openedAlerts).not.toContain(flapped.id);
    expect(s.openedEmails).toEqual(toEverySubscriber(FLAP_THRESHOLD));
  });

  it("a notice a person resolved by hand mid-outage stays theirs through the rest of the outage and the recovery", async () => {
    const worker = startWorker();
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    const notice = await prisma.statusPageIncident.findFirstOrThrow({ where: { statusPageId: pageId } });
    // What addIncidentUpdate writes: the update row, then the notice's status.
    await prisma.statusPageIncidentUpdate.create({
      data: { incidentId: notice.id, status: "RESOLVED", body: "Resolved. We are watching it closely." },
    });
    await prisma.statusPageIncident.update({
      where: { id: notice.id },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });

    for (let i = 0; i < 3; i++) expect((await worker.check(OUTAGE)).transition).toBeNull();
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    expect(await worker.reconcile(PAST_GRACE)).toEqual(NOTHING);

    const s = await observed();
    expect(s.notices).toEqual([
      { incidentId: s.incidents[0]!.id, status: "RESOLVED", updates: ["INVESTIGATING/OPENED", "RESOLVED/person"] },
    ]);
    expect(s.openedEmails).toEqual(toEverySubscriber(1));
    expect(s.resolvedEmails).toEqual([]);
    expect(s.resolvedAlerts).toEqual([s.incidents[0]!.id]);
  });

  it("a page that opts in while an outage is already going on gets its notice from the next check, its subscribers emailed once", async () => {
    // Behaviour that follows from asking on every check of an outage; the
    // opening check alone would never have published for this page.
    const worker = startWorker();
    const later = await createPage({ auto: false, name: "Acme Partners" });
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    expect((await observed(later)).notices).toEqual([]);
    expect((await observed()).openedEmails).toEqual(toEverySubscriber(1)); // the first page's subscribers

    await prisma.statusPage.update({ where: { id: later }, data: { autoIncidentNotices: true } });
    expect((await worker.check(OUTAGE)).transition).toBeNull();
    let s = await observed(later);
    expect(s.notices).toEqual([{ incidentId: s.incidents[0]!.id, status: "INVESTIGATING", updates: OPEN_NOTICE }]);
    expect(s.openedAlerts).toEqual([s.incidents[0]!.id]); // no second page
    // Both pages have the same two subscribers: each is now emailed once per page.
    expect(s.openedEmails).toEqual(toEverySubscriber(2));
    expect((await observed()).notices).toHaveLength(1); // the first page's notice is untouched

    // Checks that follow add no notice and no email.
    for (let i = 0; i < 2; i++) expect((await worker.check(OUTAGE)).transition).toBeNull();
    s = await observed(later);
    expect(s.notices).toHaveLength(1);
    expect(s.openedEmails).toEqual(toEverySubscriber(2));
    expect(s.repeatedEmailJobIds).toBe(0);
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  createAlertDispatcher,
  createCheckProcessor,
  createIntegrationDispatcher,
  DEFAULT_REGION,
  processCheckResult,
  toSnapshot,
  type AlertJobData,
  type CheckJobData,
  type CheckJobResult,
  type IntegrationJobData,
  type MonitorRow,
  type ProbeOutcome,
  type ProbeSignal,
  type ProcessResult,
} from "../src/index.js";

/**
 * An incident whose resolve fails, on PostgreSQL.
 *
 * Regression for an incident left open for good. The pipeline saved the
 * monitor UP, then failed to mark the incident RESOLVED. The job's retry and
 * every later check saw UP → UP and never tried again, and the fingerprint the
 * incident still held made the next outage's incident collide with it: that
 * outage opened nothing and paged nobody. Checks racing each other could also
 * each resolve the same incident and each send a recovery notice.
 *
 * Checks run through the worker's own check processor and the real alert and
 * integration dispatchers. Only the network (the probe) and Redis are
 * stand-ins: the queues are in-memory recorders local to each test, so
 * nothing is delivered. Postgres injects the failures itself, through a
 * trigger scoped to the monitor under test. A BullMQ retry is the processor
 * called again with the same job; a worker restart is a new Prisma client and
 * processor.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide. Also used in
// trigger names, so letters, digits and underscores only.
const RUN = `recdb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG_ID = `${RUN}_org`;

const HEALTHY: ProbeSignal = { reachable: true, responseMs: 42, statusCode: 200 };
const OUTAGE: ProbeSignal = {
  reachable: false,
  responseMs: 0,
  errorType: "connect",
  errorMessage: "connect ECONNREFUSED 203.0.113.10:443",
};
const INJECTED = /injected failure/;

describeDb("incident recovery when the resolve write fails (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let monitorId: string;
  let channelId: string;
  /** Every job handed to the alert and integration queues during the test. */
  let alertJobs: AlertJobData[];
  let integrationJobs: IntegrationJobData[];
  let workers: Array<{ stop(): Promise<void> }>;
  let faults: string[];

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    await prisma.organization.create({
      data: { id: ORG_ID, name: ORG_ID, slug: ORG_ID.replace(/_/g, "-") },
    });
    // An org-wide webhook subscription: the integration route, alongside the
    // channel bound to each monitor below.
    await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Ops webhook", endpoint: "https://hooks.acme.test/ops", enabled: true },
    });
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: ORG_ID } }).catch(() => undefined);
    await prisma.$disconnect();
  });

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
    alertJobs = [];
    integrationJobs = [];
    workers = [];
    faults = [];
  });

  afterEach(async () => {
    for (const name of faults) {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name}_trg ON "incidents"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}_fn()`);
      await prisma.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${name}_seq`);
    }
    await Promise.all(workers.map((w) => w.stop()));
  });

  /**
   * A check worker: its own Prisma client (its own connection pool) and the
   * real processor and dispatchers, recording into this test's queues.
   */
  function startWorker() {
    const client = createPrisma({ databaseUrl: DATABASE_URL! });
    const alerts = createAlertDispatcher({
      prisma: client,
      queue: { add: async (_name, data) => void alertJobs.push(data) },
    });
    const integrations = createIntegrationDispatcher({
      prisma: client,
      queue: { add: async (_name, data) => void integrationJobs.push(data) },
      webUrl: "https://app.acme.test",
    });
    const job = { data: { monitorId, organizationId: ORG_ID, region: DEFAULT_REGION } satisfies CheckJobData };
    const worker = {
      /** One run of the check job, with the probe seeing `signal`. */
      check(signal: ProbeSignal): Promise<CheckJobResult> {
        const processCheck = createCheckProcessor({ prisma: client, probes: { HTTP: async () => signal }, alerts, integrations });
        return processCheck(job as Parameters<typeof processCheck>[0]);
      },
      /** The pipeline alone, for an outcome observed at `now`. */
      async apply(outcome: ProbeOutcome, now: Date): Promise<ProcessResult> {
        const row = await client.monitor.findFirstOrThrow({ where: { id: monitorId }, include: { assertions: true } });
        return processCheckResult(client, toSnapshot(row as MonitorRow), outcome, {
          region: DEFAULT_REGION,
          now,
          alerts,
          integrations,
        });
      },
      stop: () => client.$disconnect(),
    };
    workers.push(worker);
    return worker;
  }

  /**
   * Make Postgres reject the first `times` writes that open (`insert`) or
   * resolve (`resolve`) an incident of the monitor under test, as a dropped
   * connection or a failover would. A sequence counts them because, unlike a
   * row, it is not rolled back with the transaction that failed.
   */
  async function injectFailures(on: "insert" | "resolve", times: number): Promise<void> {
    const name = `${RUN}_f${faults.length}`;
    faults.push(name);
    const when =
      on === "insert"
        ? `NEW."monitorId" = '${monitorId}'::uuid`
        : `NEW."monitorId" = '${monitorId}'::uuid AND NEW."status" = 'RESOLVED' AND OLD."status" <> 'RESOLVED'`;
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE ${name}_seq`);
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF ${when} AND nextval('${name}_seq') <= ${times} THEN
          RAISE EXCEPTION 'injected failure writing an incident of monitor %', NEW."monitorId";
        END IF;
        RETURN NEW;
      END
      $fn$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${name}_trg BEFORE ${on === "insert" ? "INSERT" : "UPDATE"} ON "incidents" FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`,
    );
  }

  /** What is stored for the monitor under test, and what was queued to anyone. */
  async function observed() {
    const [monitor, incidents, deliveries] = await Promise.all([
      prisma.monitor.findUniqueOrThrow({ where: { id: monitorId }, select: { health: true } }),
      prisma.incident.findMany({
        where: { monitorId },
        orderBy: { startedAt: "asc" },
        select: { id: true, status: true, fingerprint: true, startedAt: true, resolvedAt: true },
      }),
      prisma.notificationDelivery.count({ where: { channelId } }),
    ]);
    const alerted = (kind: string) => alertJobs.filter((j) => j.kind === kind).map((j) => j.incidentId);
    const announced = (event: string) =>
      integrationJobs.filter((j) => j.event.event === event).map((j) => j.event.url?.split("/").pop());
    return {
      health: monitor.health,
      incidents,
      deliveries,
      openedAlerts: alerted("opened"),
      resolvedAlerts: alerted("resolved"),
      openedAnnouncements: announced("incident.opened"),
      resolvedAnnouncements: announced("incident.resolved"),
    };
  }

  async function timeline(incidentId: string) {
    const [resolvedEvents, resolvedAudits] = await Promise.all([
      prisma.incidentEvent.findMany({ where: { incidentId, type: "RESOLVED" }, select: { message: true } }),
      prisma.auditLog.count({ where: { organizationId: ORG_ID, action: "incident.resolved", resourceId: incidentId } }),
    ]);
    return { resolvedEvents, resolvedAudits };
  }

  /** The next outage opens exactly one new incident and pages for it once. */
  async function expectNextOutagePagedOnce(worker: ReturnType<typeof startWorker>, earlier: string[]) {
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    expect((await worker.check(OUTAGE)).transition).toBeNull(); // still down: no second incident
    const s = await observed();
    expect(s.incidents.map((i) => i.id).slice(0, earlier.length)).toEqual(earlier);
    expect(s.incidents).toHaveLength(earlier.length + 1);
    const next = s.incidents.at(-1)!;
    expect(next).toMatchObject({ status: "OPEN", fingerprint: `${monitorId}:down` });
    expect(s.openedAlerts.filter((id) => id === next.id)).toHaveLength(1);
    expect(s.openedAnnouncements.filter((id) => id === next.id)).toHaveLength(1);
    expect(s.health).toBe("DOWN");
    return next.id;
  }

  it("the job's retry resolves the original incident, and the next outage pages once", async () => {
    const worker = startWorker();
    expect((await worker.check(OUTAGE)).transition).toBe("down");
    const [incident] = (await observed()).incidents;

    // Attempt 1 of the recovery check: the resolve write fails, so the job
    // fails, and none of it sticks. Before the fix the monitor stayed UP here.
    await injectFailures("resolve", 1);
    await expect(worker.check(HEALTHY)).rejects.toThrow(INJECTED);
    let s = await observed();
    expect(s.health).toBe("DOWN");
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "OPEN" }]);
    expect(s.resolvedAlerts).toEqual([]);

    // Attempt 2, BullMQ's retry of the same job, resolves it.
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    s = await observed();
    expect(s.health).toBe("UP");
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.incidents[0]!.resolvedAt).not.toBeNull();
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedAnnouncements).toEqual([incident!.id]);

    // Later checks have nothing left to do.
    for (let i = 0; i < 3; i++) expect((await worker.check(HEALTHY)).transition).toBeNull();
    s = await observed();
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(await timeline(incident!.id)).toMatchObject({ resolvedEvents: [{ message: expect.stringMatching(/^Recovered after/) }], resolvedAudits: 1 });

    await expectNextOutagePagedOnce(worker, [incident!.id]);
    expect((await observed()).deliveries).toBe(3); // opened, resolved, opened
  });

  it("when every attempt of the job fails, the next check on a restarted worker resolves it", async () => {
    const before = startWorker();
    await before.check(OUTAGE);
    const [incident] = (await observed()).incidents;

    // Both attempts of the recovery job fail; BullMQ gives up on it.
    await injectFailures("resolve", 2);
    await expect(before.check(HEALTHY)).rejects.toThrow(INJECTED);
    await expect(before.check(HEALTHY)).rejects.toThrow(INJECTED);
    expect((await observed()).health).toBe("DOWN");
    await before.stop();

    // The worker restarts; the next scheduled check resolves the incident.
    const after = startWorker();
    expect((await after.check(HEALTHY)).transition).toBe("recovered");
    expect((await after.check(HEALTHY)).transition).toBeNull();
    const s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedAnnouncements).toEqual([incident!.id]);

    await expectNextOutagePagedOnce(after, [incident!.id]);
  });

  it("concurrent and repeated recovery checks resolve it once and send one recovery notice", async () => {
    const pool = [startWorker(), startWorker()];
    await pool[0]!.check(OUTAGE);
    const [incident] = (await observed()).incidents;

    // Six checks at once on two workers; the first write to resolve fails.
    await injectFailures("resolve", 1);
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => pool[i % 2]!.check(HEALTHY)));
    const failed = results.filter((r) => r.status === "rejected");
    const transitions = results.flatMap((r) => (r.status === "fulfilled" ? [r.value.transition] : []));
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect(String((failed[0] as PromiseRejectedResult).reason)).toMatch(INJECTED);
    expect(transitions.filter((t) => t === "recovered")).toHaveLength(1);

    // The failed job's retry, and another round of concurrent checks, find
    // nothing left to resolve.
    expect((await pool[1]!.check(HEALTHY)).transition).toBeNull();
    const again = await Promise.all(Array.from({ length: 6 }, (_, i) => pool[i % 2]!.check(HEALTHY)));
    expect(again.map((r) => r.transition)).toEqual(Array(6).fill(null));

    const s = await observed();
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
    expect(s.resolvedAlerts).toEqual([incident!.id]);
    expect(s.resolvedAnnouncements).toEqual([incident!.id]);
    expect(s.deliveries).toBe(2); // opened, resolved
    expect(await timeline(incident!.id)).toMatchObject({ resolvedEvents: [{}], resolvedAudits: 1 });

    // The next outage, seen by several checks at once: one incident, one page.
    const downs = await Promise.all(Array.from({ length: 4 }, (_, i) => pool[i % 2]!.check(OUTAGE)));
    expect(downs.filter((r) => r.transition === "down")).toHaveLength(1);
    const after = await observed();
    expect(after.incidents).toHaveLength(2);
    const next = after.incidents[1]!;
    expect(next).toMatchObject({ status: "OPEN", fingerprint: `${monitorId}:down` });
    expect(after.openedAlerts).toEqual([incident!.id, next.id]);
    expect(after.openedAnnouncements.filter((id) => id === next.id)).toHaveLength(1);
  });

  it("a success observed before the incident began does not close it", async () => {
    const worker = startWorker();
    await worker.check(OUTAGE);
    const [incident] = (await observed()).incidents;

    // A check that was under way when the outage was detected (another
    // region, a delayed job) reports success from before it began.
    const healthy: ProbeOutcome = { status: "UP", responseMs: 40, statusCode: 200, validations: [], attempts: 1 };
    const stale = await worker.apply(healthy, new Date(incident!.startedAt.getTime() - 5_000));
    expect(stale).toMatchObject({ superseded: true, transition: null, newHealth: "DOWN" });
    let s = await observed();
    expect(s.health).toBe("DOWN");
    expect(s.incidents).toMatchObject([{ id: incident!.id, status: "OPEN" }]);
    expect(s.resolvedAlerts).toEqual([]);
    // Recorded all the same.
    expect(await prisma.checkResult.count({ where: { monitorId, status: "UP" } })).toBe(1);

    // A current success does resolve it.
    expect((await worker.check(HEALTHY)).transition).toBe("recovered");
    s = await observed();
    expect(s.resolvedAlerts).toEqual([incident!.id]);
  });

  it("a transient failure opening an incident fails the check instead of losing the outage", async () => {
    const worker = startWorker();
    await worker.check(HEALTHY);

    // Before the fix this error was swallowed as "already open": the monitor
    // went DOWN with no incident, and nobody was paged for the outage at all.
    await injectFailures("insert", 1);
    await expect(worker.check(OUTAGE)).rejects.toThrow(INJECTED);
    let s = await observed();
    expect(s.health).toBe("UP");
    expect(s.incidents).toEqual([]);
    expect(s.openedAlerts).toEqual([]);

    // BullMQ's retry opens it and pages once.
    const id = await expectNextOutagePagedOnce(worker, []);
    s = await observed();
    expect(s.openedAlerts).toEqual([id]);
  });

  describe("incidents people act on", () => {
    it("an acknowledged incident still resolves on recovery, once", async () => {
      const worker = startWorker();
      await worker.check(OUTAGE);
      const [incident] = (await observed()).incidents;
      // What POST /incidents/:id/acknowledge writes.
      await prisma.incident.update({
        where: { id: incident!.id },
        data: {
          status: "ACKNOWLEDGED",
          acknowledgedAt: new Date(),
          events: { create: { type: "ACKNOWLEDGED", message: "Acknowledged." } },
        },
      });

      expect((await worker.check(HEALTHY)).transition).toBe("recovered");
      expect((await worker.check(HEALTHY)).transition).toBeNull();
      const s = await observed();
      expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
      expect(s.resolvedAlerts).toEqual([incident!.id]);
    });

    it("an incident resolved by hand stays as resolved, with no recovery notice", async () => {
      const worker = startWorker();
      await worker.check(OUTAGE);
      const [incident] = (await observed()).incidents;
      // What POST /incidents/:id/resolve writes, while the monitor is still down.
      const resolvedAt = new Date();
      await prisma.incident.update({
        where: { id: incident!.id },
        data: {
          status: "RESOLVED",
          resolvedAt,
          durationSec: 1,
          fingerprint: null,
          events: { create: { type: "RESOLVED", message: "Resolved manually." } },
        },
      });

      // The outage goes on: no new incident, no page.
      expect((await worker.check(OUTAGE)).transition).toBeNull();
      // Recovery: nothing open to resolve, so no recovery notice.
      expect((await worker.check(HEALTHY)).transition).toBeNull();
      const s = await observed();
      expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", resolvedAt }]);
      expect(s.openedAlerts).toEqual([incident!.id]);
      expect(s.resolvedAlerts).toEqual([]);
      expect((await timeline(incident!.id)).resolvedEvents).toEqual([{ message: "Resolved manually." }]);

      await expectNextOutagePagedOnce(worker, [incident!.id]);
    });

    it("a monitor paused during an outage and resumed after it resolves the incident", async () => {
      const worker = startWorker();
      await worker.check(OUTAGE);
      const [incident] = (await observed()).incidents;
      const pauseAndResume = async () => {
        // What POST /monitors/:id/pause and then /resume write.
        await prisma.monitor.update({ where: { id: monitorId }, data: { state: "PAUSED", health: "PAUSED" } });
        await prisma.monitor.update({
          where: { id: monitorId },
          data: { state: "ACTIVE", health: "PENDING", consecutiveFailures: 0, consecutiveSuccesses: 0 },
        });
      };

      // Resumed while still down: the outage goes on under the same incident.
      await pauseAndResume();
      expect((await worker.check(OUTAGE)).transition).toBeNull();
      expect((await observed()).openedAlerts).toEqual([incident!.id]);

      // Resumed after it ended: PENDING → UP is no recovery edge, but the
      // incident is open while the monitor is up, so it resolves.
      await pauseAndResume();
      expect((await worker.check(HEALTHY)).transition).toBe("recovered");
      const s = await observed();
      expect(s.incidents).toMatchObject([{ id: incident!.id, status: "RESOLVED", fingerprint: null }]);
      expect(s.resolvedAlerts).toEqual([incident!.id]);

      await expectNextOutagePagedOnce(worker, [incident!.id]);
    });
  });

  describe("an incident already left open by the old code", () => {
    /** What a lost resolve left behind: the monitor UP, its incident OPEN and holding the fingerprint. */
    async function strand(): Promise<string> {
      await prisma.monitor.update({
        where: { id: monitorId },
        data: { health: "UP", consecutiveFailures: 0, consecutiveSuccesses: 4 },
      });
      const incident = await prisma.incident.create({
        data: {
          organizationId: ORG_ID,
          monitorId,
          title: "Checkout API is down",
          fingerprint: `${monitorId}:down`,
          startedAt: new Date(Date.now() - 3_600_000),
        },
        select: { id: true },
      });
      return incident.id;
    }

    it("is resolved by the next healthy check, with one recovery notice", async () => {
      const stranded = await strand();
      const worker = startWorker();
      expect((await worker.check(HEALTHY)).transition).toBe("recovered");
      expect((await worker.check(HEALTHY)).transition).toBeNull();
      const s = await observed();
      expect(s.incidents).toMatchObject([{ id: stranded, status: "RESOLVED", fingerprint: null }]);
      expect(s.resolvedAlerts).toEqual([stranded]);
      expect((await timeline(stranded)).resolvedEvents).toEqual([
        { message: expect.stringMatching(/already back up/) },
      ]);

      await expectNextOutagePagedOnce(worker, [stranded]);
    });

    it("is resolved before the next outage opens its own incident and pages once", async () => {
      const stranded = await strand();
      const worker = startWorker();
      const id = await expectNextOutagePagedOnce(worker, [stranded]);
      const s = await observed();
      expect(s.incidents).toMatchObject([
        { id: stranded, status: "RESOLVED", fingerprint: null },
        { id, status: "OPEN" },
      ]);
      expect(s.resolvedAlerts).toEqual([stranded]);
      expect(s.openedAlerts).toEqual([id]);
    });
  });
});

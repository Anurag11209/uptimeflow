import { pino } from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  createAlertDispatcher,
  createCheckProcessor,
  createIntegrationDispatcher,
  createScheduler,
  DEFAULT_REGION,
  schedulerId,
  type AlertJobData,
  type CheckJobData,
  type CheckJobResult,
  type EscalationStarter,
  type IntegrationJobData,
  type ProbeSignal,
  type SchedulableQueue,
} from "@backend-uptime/monitoring";
import { createAuditLogService } from "../src/services/audit-log.service.js";
import {
  createMaintenanceWindowService,
  type MaintenanceWindowService,
} from "../src/services/maintenance-window.service.js";

/**
 * #13 — monitoring and maintenance windows, as one workflow, on PostgreSQL.
 *
 * Windows are scheduled and cancelled through the API's own service (what
 * POST and DELETE /v1/organizations/:id/maintenance-windows call). Checks are
 * scheduled by the worker's scheduler and run by its BullMQ check processor,
 * with the real alert, integration and escalation hand-offs. Only the network
 * (the probe), Redis (the queues) and the clock are stand-ins; the clock is
 * pinned per check so each one lands before, inside or after a window.
 *
 * The unit tests (packages/monitoring/tests/maintenance-suppression.test.ts,
 * pipeline.test.ts, state-machine.test.ts) cover each rule against fakes, one
 * check at a time. What only a run like this shows is the sequence: the
 * monitor stays scheduled and every check is stored while nobody is paged,
 * and paging comes back on its own when the window ends or is cancelled.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide.
const RUN = `mwdb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG_ID = `${RUN}_org`;
const actor = { id: `${RUN}_user`, type: "user" as const };

/** Checks are pinned to minutes after 10:00 UTC on a fixed day. */
const T0 = Date.UTC(2026, 2, 2, 10, 0, 0);
const at = (minute: number): Date => new Date(T0 + minute * 60_000);

const HEALTHY: ProbeSignal = { reachable: true, responseMs: 42, statusCode: 200 };
const OUTAGE: ProbeSignal = {
  reachable: false,
  responseMs: 0,
  errorType: "connect",
  errorMessage: "connect ECONNREFUSED 203.0.113.10:443",
};

/** In-memory stand-in for the BullMQ queue the scheduler reconciles. */
function schedulableQueue() {
  const schedulers = new Map<string, { every: number; data: CheckJobData }>();
  const queue: SchedulableQueue = {
    async upsertJobScheduler(id, repeat, template) {
      schedulers.set(id, { every: repeat.every, data: template.data });
    },
    async getJobSchedulers() {
      return [...schedulers].map(([key, s]) => ({ key, every: s.every }));
    },
    async removeJobScheduler(id) {
      return schedulers.delete(id);
    },
  };
  return { queue, schedulers };
}

describeDb("maintenance windows in the monitoring workflow (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let windows: MaintenanceWindowService;
  let monitorId: string;
  let channelId: string;
  let alertJobs: AlertJobData[];
  let integrationJobs: IntegrationJobData[];
  let escalation: { start: Mock<EscalationStarter["start"]> };
  let tick: (minute: number, signal: ProbeSignal) => Promise<CheckJobResult>;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    await prisma.organization.create({
      data: { id: ORG_ID, name: ORG_ID, slug: ORG_ID.replace(/_/g, "-") },
    });
    // The member who schedules and cancels windows (audit rows reference it).
    await prisma.user.create({
      data: { id: actor.id, name: "Ops lead", email: `${RUN}@acme.test`, emailVerified: true },
    });
    // An org-wide webhook subscription: the integration route, alongside the
    // channel bound to each monitor below.
    await prisma.webhookIntegration.create({
      data: {
        organizationId: ORG_ID,
        name: "Ops webhook",
        endpoint: "https://hooks.acme.test/ops",
        enabled: true,
      },
    });
    windows = createMaintenanceWindowService({
      prisma,
      auditLogs: createAuditLogService({ prisma, logger: pino({ level: "silent" }) }),
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await prisma.organization.deleteMany({ where: { id: ORG_ID } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: actor.id } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    const policy = await prisma.escalationPolicy.create({
      data: { organizationId: ORG_ID, name: "Primary on-call" },
      select: { id: true },
    });
    const monitor = await prisma.monitor.create({
      data: {
        organizationId: ORG_ID,
        name: "Checkout API",
        type: "HTTP",
        url: "https://checkout.acme.test/health",
        retries: 0, // no in-check retry backoff: one probe call per check
        escalationPolicyId: policy.id,
      },
      select: { id: true },
    });
    monitorId = monitor.id;
    const channel = await prisma.alertChannel.create({
      data: {
        organizationId: ORG_ID,
        type: "EMAIL",
        name: "On-call email",
        config: { email: "oncall@acme.test" },
      },
      select: { id: true },
    });
    channelId = channel.id;
    await prisma.monitorChannel.create({ data: { monitorId, channelId } });

    alertJobs = [];
    integrationJobs = [];
    escalation = { start: vi.fn<EscalationStarter["start"]>(async () => true) };

    let signal = HEALTHY;
    const processCheck = createCheckProcessor({
      prisma,
      probes: { HTTP: async () => signal },
      alerts: createAlertDispatcher({
        prisma,
        queue: { add: async (_name, data) => void alertJobs.push(data) },
      }),
      integrations: createIntegrationDispatcher({
        prisma,
        queue: { add: async (_name, data) => void integrationJobs.push(data) },
        webUrl: "https://app.acme.test",
      }),
      escalation,
    });
    const regionQueue = schedulableQueue();
    const scheduler = createScheduler({
      prisma,
      queues: new Map([[DEFAULT_REGION, regionQueue.queue]]),
    });

    // One scheduler sync, then the check job it scheduled, at `minute`.
    tick = async (minute, next) => {
      vi.setSystemTime(at(minute));
      await scheduler.sync();
      const scheduled = regionQueue.schedulers.get(schedulerId(monitorId, DEFAULT_REGION));
      expect(scheduled, `monitor still scheduled at minute ${minute}`).toBeDefined();
      signal = next;
      return processCheck({ data: scheduled!.data } as Parameters<typeof processCheck>[0]);
    };

    // Fake only Date: Prisma and pg keep their real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What is stored for the monitor under test, and what reached anyone. */
  async function observed() {
    const [monitor, checks, incidents, deliveries] = await Promise.all([
      prisma.monitor.findUniqueOrThrow({
        where: { id: monitorId },
        select: { health: true, consecutiveFailures: true, lastCheckedAt: true },
      }),
      prisma.checkResult.findMany({
        where: { monitorId },
        orderBy: { checkedAt: "asc" },
        select: { status: true, checkedAt: true },
      }),
      prisma.incident.findMany({
        where: { monitorId },
        orderBy: { startedAt: "asc" },
        select: { id: true, status: true, startedAt: true, resolvedAt: true },
      }),
      prisma.notificationDelivery.count({ where: { channelId } }),
    ]);
    return { monitor, checks, incidents, deliveries };
  }

  function expectNobodyNotified(state: Awaited<ReturnType<typeof observed>>): void {
    expect(state.incidents).toEqual([]);
    expect(state.deliveries).toBe(0);
    expect(alertJobs).toEqual([]);
    expect(integrationJobs).toEqual([]);
    expect(escalation.start).not.toHaveBeenCalled();
  }

  it("keeps checking through a window, pages nobody inside it, and pages once it ends", async () => {
    await windows.create(ORG_ID, actor, {
      title: "Database upgrade",
      startsAt: at(10),
      endsAt: at(40),
      monitorIds: [monitorId],
    });

    // Before the window: an ordinary healthy check.
    expect(await tick(5, HEALTHY)).toMatchObject({ status: "UP", transition: null });

    // The service is down for the whole upgrade...
    for (const minute of [15, 20, 25, 30, 35]) {
      expect(await tick(minute, OUTAGE)).toMatchObject({ status: "DOWN", transition: null });
    }

    // ...and every check was still scheduled, run and stored...
    let state = await observed();
    expect(state.checks.map((c) => c.status)).toEqual([
      "UP",
      "DOWN",
      "DOWN",
      "DOWN",
      "DOWN",
      "DOWN",
    ]);
    expect(state.checks.map((c) => c.checkedAt)).toEqual([
      at(5),
      at(15),
      at(20),
      at(25),
      at(30),
      at(35),
    ]);
    expect(state.monitor).toMatchObject({
      health: "MAINTENANCE",
      consecutiveFailures: 5,
      lastCheckedAt: at(35),
    });
    // ...while no incident opened and no route was paged.
    expectNobodyNotified(state);

    // The window closed at :40 with the service still down: the next check pages.
    expect(await tick(45, OUTAGE)).toMatchObject({ status: "DOWN", transition: "down" });
    state = await observed();
    expect(state.monitor.health).toBe("DOWN");
    expect(state.incidents).toMatchObject([
      { status: "OPEN", startedAt: at(45), resolvedAt: null },
    ]);
    const incidentId = state.incidents[0]!.id;
    expect(alertJobs).toMatchObject([{ kind: "opened", channelId, incidentId }]);
    expect(integrationJobs).toHaveLength(1);
    expect(escalation.start).toHaveBeenCalledTimes(1);
    expect(escalation.start).toHaveBeenCalledWith(
      expect.objectContaining({ incidentId, monitorId }),
    );
    expect(state.deliveries).toBe(1);

    // Recovery is reported as usual.
    expect(await tick(50, HEALTHY)).toMatchObject({ status: "UP", transition: "recovered" });
    state = await observed();
    expect(state.incidents).toMatchObject([
      { id: incidentId, status: "RESOLVED", resolvedAt: at(50) },
    ]);
    expect(alertJobs.map((job) => job.kind)).toEqual(["opened", "resolved"]);
    expect(state.checks).toHaveLength(8);
  });

  it("pages as soon as a window is cancelled early, while it was still scheduled to run", async () => {
    const window = await windows.create(ORG_ID, actor, {
      title: "Planned failover",
      startsAt: at(0),
      endsAt: at(120),
      monitorIds: [monitorId],
    });

    expect(await tick(5, OUTAGE)).toMatchObject({ status: "DOWN", transition: null });
    let state = await observed();
    expect(state.monitor.health).toBe("MAINTENANCE");
    expectNobodyNotified(state);

    // Cancel it at :10 — what DELETE /maintenance-windows/:id does.
    vi.setSystemTime(at(10));
    await windows.delete(ORG_ID, actor, window.id);
    expect((await windows.list(ORG_ID)).map((w) => w.id)).not.toContain(window.id);
    // A soft delete: the row keeps its original schedule, which still covers :15.
    expect(
      await prisma.maintenanceWindow.findUniqueOrThrow({ where: { id: window.id } }),
    ).toMatchObject({
      deletedAt: at(10),
      endsAt: at(120),
    });

    // Well inside the original schedule, the same outage now pages.
    expect(await tick(15, OUTAGE)).toMatchObject({ status: "DOWN", transition: "down" });
    state = await observed();
    expect(state.checks.map((c) => c.status)).toEqual(["DOWN", "DOWN"]);
    expect(state.monitor.health).toBe("DOWN");
    expect(state.incidents).toMatchObject([{ status: "OPEN", startedAt: at(15) }]);
    expect(alertJobs).toMatchObject([
      { kind: "opened", channelId, incidentId: state.incidents[0]!.id },
    ]);
    expect(integrationJobs).toHaveLength(1);
    expect(escalation.start).toHaveBeenCalledTimes(1);
  });
});

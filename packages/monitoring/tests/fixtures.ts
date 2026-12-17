import type { PrismaClient } from "@backend-uptime/db";
import type {
  AlertContext,
  AlertDispatcher,
  EscalationContext,
  EscalationStarter,
  MonitorSnapshot,
  ProbeSignal,
  StatusNoticePublisher,
} from "../src/index.js";

/** A baseline HTTP monitor snapshot; override any field per test. */
export function snap(over: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    id: "mon_1",
    organizationId: "org_1",
    name: "Acme API",
    type: "HTTP",
    url: "https://example.com",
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
    timeoutSeconds: 30,
    retries: 0,
    intervalSeconds: 60,
    failureThreshold: 1,
    successThreshold: 1,
    escalationPolicyId: null,
    health: "PENDING",
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastCheckedAt: null,
    assertions: [],
    ...over,
  };
}

/** A reachable probe signal; override per test. */
export function sig(over: Partial<ProbeSignal> = {}): ProbeSignal {
  return { reachable: true, responseMs: 120, statusCode: 200, headers: {}, body: "", ...over };
}

export interface CapturedWrites {
  checkResults: Array<Record<string, unknown>>;
  monitorUpdates: Array<Record<string, unknown>>;
  incidentCreates: Array<Record<string, unknown>>;
  incidentUpdates: Array<{ where: unknown; data: Record<string, unknown> }>;
  incidentEvents: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
}

export interface MockPrismaOptions {
  maintenance?: boolean;
  openIncident?: { id: string; startedAt: Date } | null;
  monitorRow?: Record<string, unknown> | null;
  /** Number of recent incidents detectFlapping sees (>= FLAP_THRESHOLD ⇒ flapping). */
  incidentCount?: number;
  /**
   * incident.create fails on the unique (monitorId, fingerprint) index, as it
   * does when another region already opened the incident, or when an outage
   * outlived a pause (resuming resets the monitor's health, not its incident).
   */
  incidentCreateConflict?: boolean;
  /** Stored windows, filtered by the pipeline's own query (overrides `maintenance`). */
  maintenanceWindows?: FakeMaintenanceWindow[];
}

/** A stored maintenance window, as the pipeline's query sees it. */
export interface FakeMaintenanceWindow {
  id: string;
  organizationId: string;
  monitorIds: string[];
  startsAt: Date;
  endsAt: Date;
  suppressAlerts: boolean;
  deletedAt: Date | null;
}

interface MaintenanceWhere {
  organizationId?: string;
  deletedAt?: null;
  suppressAlerts?: boolean;
  startsAt?: { lte: Date };
  endsAt?: { gte: Date };
  monitors?: { some: { id: string } };
}

/**
 * Applies a `where` the way the database would: a condition that is not in
 * the query does not filter. That is the point — a query that forgets
 * `deletedAt: null` gets deleted rows back, here as in PostgreSQL.
 */
function matchesWindow(w: FakeMaintenanceWindow, where: MaintenanceWhere): boolean {
  if (where.organizationId !== undefined && w.organizationId !== where.organizationId) return false;
  if ("deletedAt" in where && where.deletedAt === null && w.deletedAt !== null) return false;
  if (where.suppressAlerts !== undefined && w.suppressAlerts !== where.suppressAlerts) return false;
  if (where.startsAt && !(w.startsAt <= where.startsAt.lte)) return false;
  if (where.endsAt && !(w.endsAt >= where.endsAt.gte)) return false;
  if (where.monitors && !w.monitorIds.includes(where.monitors.some.id)) return false;
  return true;
}

/** Capturing alert dispatcher double for pipeline tests. */
export function spyDispatcher(): { alerts: AlertDispatcher; calls: AlertContext[] } {
  const calls: AlertContext[] = [];
  return {
    calls,
    alerts: {
      dispatch: async (ctx) => {
        calls.push(ctx);
        // No claims: these pipeline tests assert routing, not dedupe. An empty
        // map is also what a monitor with no integration-backed channel yields,
        // so the fan-out still delivers every subscription.
        return { enqueued: 1, claims: new Map<string, string>() };
      },
      dispatchToChannels: async (ctx) => ctx.channelIds.length,
    },
  };
}

/** Capturing escalation starter double for pipeline tests. */
export function spyEscalation(): { escalation: EscalationStarter; starts: EscalationContext[] } {
  const starts: EscalationContext[] = [];
  return {
    starts,
    escalation: {
      start: async (ctx) => {
        starts.push(ctx);
        return true;
      },
    },
  };
}

/** In-memory Prisma double that records the engine's writes. */
export function mockPrisma(options: MockPrismaOptions = {}): {
  prisma: PrismaClient;
  writes: CapturedWrites;
} {
  const writes: CapturedWrites = {
    checkResults: [],
    monitorUpdates: [],
    incidentCreates: [],
    incidentUpdates: [],
    incidentEvents: [],
    audits: [],
  };

  const prisma = {
    maintenanceWindow: {
      findFirst: async ({ where }: { where: MaintenanceWhere }) => {
        if (options.maintenanceWindows) {
          const match = options.maintenanceWindows.find((w) => matchesWindow(w, where));
          return match ? { id: match.id } : null;
        }
        return options.maintenance ? { id: "mw_1" } : null;
      },
    },
    checkResult: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        writes.checkResults.push(data);
        return { id: "cr_1" };
      },
    },
    monitor: {
      update: async ({ data }: { data: Record<string, unknown> }) => {
        writes.monitorUpdates.push(data);
        return {};
      },
      findFirst: async () => options.monitorRow ?? null,
    },
    incident: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.incidentCreateConflict) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        writes.incidentCreates.push(data);
        return { id: "inc_1" };
      },
      findFirst: async () => options.openIncident ?? null,
      count: async () => options.incidentCount ?? 0,
      update: async ({ where, data }: { where: unknown; data: Record<string, unknown> }) => {
        writes.incidentUpdates.push({ where, data });
        return {};
      },
    },
    incidentEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        writes.incidentEvents.push(data);
        return { id: "ev_1" };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        writes.audits.push(data);
        return {};
      },
    },
  } as unknown as PrismaClient;

  return { prisma, writes };
}

/** A call the publisher double captured: about an incident, or about a monitor found still down. */
export type StatusNoticeCall =
  | { kind: "opened" | "resolved"; incidentId: string }
  | { kind: "still-down"; monitorId: string; organizationId: string };

/** Capturing automatic-notice publisher double; `fail` makes every call throw. */
export function spyStatusNotices(options: { fail?: boolean; order?: string[] } = {}): {
  statusNotices: StatusNoticePublisher;
  calls: StatusNoticeCall[];
} {
  const calls: StatusNoticeCall[] = [];
  const record = (call: StatusNoticeCall) => {
    calls.push(call);
    options.order?.push(`notice:${call.kind}`);
    if (options.fail) throw new Error("status notice store unavailable");
  };
  return {
    calls,
    statusNotices: {
      incidentOpened: async (incidentId) => {
        record({ kind: "opened", incidentId });
        return { published: 1, resolved: 0, alreadyDone: 0 };
      },
      monitorStillDown: async (monitor) => {
        record({ kind: "still-down", monitorId: monitor.id, organizationId: monitor.organizationId });
        return { published: 0, resolved: 0, alreadyDone: 1 };
      },
      incidentResolved: async (incidentId) => {
        record({ kind: "resolved", incidentId });
        return { published: 0, resolved: 1, alreadyDone: 0 };
      },
    },
  };
}

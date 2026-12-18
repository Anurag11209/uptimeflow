import type { CheckStatus, MonitorHealth, Prisma, PrismaClient, ProbeRegion } from "@backend-uptime/db";
import type { AuditEvent } from "@backend-uptime/shared";
import type { AlertDispatcher } from "./alerting/dispatcher.js";
import type { IntegrationDispatcher } from "./integrations/dispatcher.js";
import type { EscalationStarter } from "./escalation/engine.js";
import { detectFlapping } from "./flapping.js";
import { DEFAULT_REGION } from "./queues.js";
import { toMonitorState, transition, type MonitorState } from "./state-machine.js";
import type { AssertionDef, MonitorSnapshot, ProbeOutcome } from "./types.js";

const isSuccessStatus = (s: CheckStatus): boolean => s === "UP" || s === "DEGRADED";
const MAX_ERR = 500;

/**
 * Limits for a check's state-step transaction. Every check job in a worker
 * shares one connection pool, and node-postgres queues a query for as long as
 * the pool is busy. Prisma's default 2 s wait to start a transaction would
 * instead fail checks under load that used to queue. The step itself is a
 * handful of single-row statements.
 */
const STATE_STEP_TX = { maxWait: 10_000, timeout: 10_000 } as const;

export interface PipelineLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface ProcessOptions {
  region: ProbeRegion;
  now?: Date;
  /** True when this result is a heartbeat ping (so lastCheckedAt is stamped). */
  isHeartbeatPing?: boolean;
  /** Optional alert fan-out; when absent, incidents are recorded without alerts. */
  alerts?: AlertDispatcher;
  /** Optional integration fan-out (Slack/Discord/webhooks); fired on open/resolve. */
  integrations?: IntegrationDispatcher;
  /** Optional escalation engine; used when the monitor has an escalation policy. */
  escalation?: EscalationStarter;
  logger?: PipelineLogger;
}

export interface ProcessResult {
  checkStatus: CheckStatus;
  previousHealth: MonitorHealth;
  newHealth: MonitorHealth;
  state: MonitorState;
  /** Incident-level transition: opened, resolved, or neither. */
  transition: "down" | "recovered" | null;
  inMaintenance: boolean;
  flapping: boolean;
  incidentId: string | null;
  /**
   * The incident this check resolved, if any. On a "recovered" transition it
   * equals incidentId. On a "down" transition it is an earlier incident that
   * was still open although its monitor had recovered, resolved before the
   * new one opened.
   */
  recoveredIncidentId: string | null;
  alertsEnqueued: number;
  /**
   * True for a successful check observed before the monitor's open incident
   * began. It is recorded but not applied: see processCheckResult.
   */
  superseded: boolean;
}

/** Prisma monitor row shape the engine maps into a snapshot. */
export interface MonitorRow {
  id: string;
  organizationId: string;
  name: string;
  type: MonitorSnapshot["type"];
  url: string | null;
  host: string | null;
  port: number | null;
  httpMethod: MonitorSnapshot["httpMethod"];
  requestHeaders: unknown;
  requestBody: string | null;
  expectedStatus: number | null;
  keyword: string | null;
  keywordInverted: boolean;
  followRedirects: boolean;
  verifySsl: boolean;
  timeoutSeconds: number;
  retries: number;
  intervalSeconds: number;
  failureThreshold: number;
  successThreshold: number;
  escalationPolicyId: string | null;
  health: MonitorHealth;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastCheckedAt: Date | null;
  assertions: AssertionDef[];
}

/** Map a Prisma monitor row (with assertions) into a probe-ready snapshot. */
export function toSnapshot(row: MonitorRow): MonitorSnapshot {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    type: row.type,
    url: row.url,
    host: row.host,
    port: row.port,
    httpMethod: row.httpMethod,
    requestHeaders: (row.requestHeaders as Record<string, string> | null) ?? null,
    requestBody: row.requestBody,
    expectedStatus: row.expectedStatus,
    keyword: row.keyword,
    keywordInverted: row.keywordInverted,
    followRedirects: row.followRedirects,
    verifySsl: row.verifySsl,
    timeoutSeconds: row.timeoutSeconds,
    retries: row.retries,
    intervalSeconds: row.intervalSeconds,
    failureThreshold: row.failureThreshold,
    successThreshold: row.successThreshold,
    escalationPolicyId: row.escalationPolicyId,
    health: row.health,
    consecutiveFailures: row.consecutiveFailures,
    consecutiveSuccesses: row.consecutiveSuccesses,
    lastCheckedAt: row.lastCheckedAt,
    assertions: row.assertions,
  };
}

/**
 * True while an alert-suppressing maintenance window covers the monitor.
 *
 * Suppression is the one switch that turns a real outage into silence, so only
 * a window somebody can still see may throw it. A deleted window (`deletedAt`,
 * a soft delete) is gone from the API and the dashboard: if it kept counting,
 * alerts would stay off with nothing on screen to explain or end it. The
 * window must also belong to the monitor's own organization.
 */
async function isInMaintenance(
  prisma: PrismaClient,
  monitor: Pick<MonitorSnapshot, "id" | "organizationId">,
  now: Date,
): Promise<boolean> {
  const window = await prisma.maintenanceWindow.findFirst({
    where: {
      organizationId: monitor.organizationId,
      deletedAt: null,
      suppressAlerts: true,
      startsAt: { lte: now },
      endsAt: { gte: now },
      monitors: { some: { id: monitor.id } },
    },
    select: { id: true },
  });
  return window !== null;
}

/** The root client, or the client of the transaction a state step runs in. */
type Db = Prisma.TransactionClient;

async function writeAudit(db: Db, event: AuditEvent): Promise<void> {
  await db.auditLog.create({
    data: {
      organizationId: event.organizationId ?? null,
      actorId: event.actorId ?? null,
      actorType: event.actorType,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId ?? null,
      metadata: (event.metadata ?? undefined) as object | undefined,
    },
  });
}

async function addEvent(
  db: Db,
  incidentId: string,
  type: string,
  message: string,
  now: Date,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await db.incidentEvent.create({
    data: { incidentId, type: type as never, message, metadata: metadata as object | undefined, createdAt: now },
  });
}

/**
 * Dedupe key of the one automatic ("down") incident a monitor can have open,
 * unique per monitor. Resolving an incident gives the key up, both here and in
 * the API's manual resolve, so the next outage can open a fresh incident.
 */
const downFingerprint = (monitorId: string): string => `${monitorId}:down`;

interface OpenIncident {
  id: string;
  startedAt: Date;
}

/**
 * The monitor's automatic incident that is still open (OPEN or ACKNOWLEDGED),
 * if any: the row holding its down fingerprint. An incident somebody resolved
 * by hand has given the fingerprint up, so the pipeline never touches it again.
 */
async function findOpenIncident(db: Db, monitorId: string): Promise<OpenIncident | null> {
  return db.incident.findFirst({
    where: { monitorId, fingerprint: downFingerprint(monitorId), status: { not: "RESOLVED" } },
    select: { id: true, startedAt: true },
  });
}

interface MonitorStateRow {
  health: MonitorHealth;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
}

/**
 * Lock the monitor's row until the transaction ends, and read its state as the
 * checks before this one left it.
 *
 * Every writer of the row queues here: this job's own BullMQ retry, the next
 * scheduled check, an overlapping one, another region's, a pause or resume.
 * NO KEY UPDATE, as for billing events, so rows that merely reference the
 * monitor (other checks' results) can still be inserted meanwhile.
 */
async function lockMonitorState(db: Db, monitor: MonitorSnapshot): Promise<MonitorStateRow> {
  // A worker that vanishes mid-step without closing its connection (host
  // lost, network cut) would leave the lock held until TCP keepalive gave up
  // on it, which can take hours, and every check of the monitor would queue
  // behind it. Postgres ends this transaction instead once it has sat idle
  // for the step's time limit. A worker process that merely dies closes its
  // connection, and Postgres rolls back at once.
  await db.$executeRaw`SELECT set_config('idle_in_transaction_session_timeout', ${String(STATE_STEP_TX.timeout)}, true)`;
  const rows = await db.$queryRaw<MonitorStateRow[]>`
    SELECT "health", "consecutiveFailures", "consecutiveSuccesses"
    FROM "monitors"
    WHERE "id" = ${monitor.id}::uuid
    FOR NO KEY UPDATE`;
  // No row: the monitor was deleted outright, with its organization, after
  // this check loaded it. Go on from the snapshot; the monitor update then
  // fails the job, as it always has for a monitor that no longer exists.
  return (
    rows[0] ?? {
      health: monitor.health,
      consecutiveFailures: monitor.consecutiveFailures,
      consecutiveSuccesses: monitor.consecutiveSuccesses,
    }
  );
}

/**
 * Open the monitor's automatic incident. Runs under the monitor lock and only
 * after findOpenIncident found none, so no other check can hold the
 * fingerprint. A failure here therefore rolls the whole state step back, and
 * the job's retry or the next check opens the incident instead.
 *
 * This used to swallow every error as "an incident is already open". That
 * also swallowed transient failures, and the collision with an incident whose
 * resolve had been lost: the outage got no incident and paged nobody.
 */
async function openIncident(db: Db, monitor: MonitorSnapshot, outcome: ProbeOutcome, now: Date): Promise<string> {
  const incident = await db.incident.create({
    data: {
      organizationId: monitor.organizationId,
      monitorId: monitor.id,
      status: "OPEN",
      severity: "MAJOR",
      title: `${monitor.name} is down`,
      summary: outcome.errorMessage?.slice(0, MAX_ERR) ?? `${monitor.type} check failed`,
      cause: outcome.errorType ?? null,
      // Dedupe key: only one active "down" incident per monitor.
      fingerprint: downFingerprint(monitor.id),
      startedAt: now,
      createdAt: now,
      events: {
        create: {
          type: "DETECTED",
          message: outcome.errorMessage?.slice(0, MAX_ERR) ?? null,
          metadata: { errorType: outcome.errorType ?? null, status: outcome.status },
          createdAt: now,
        },
      },
    },
    select: { id: true },
  });
  return incident.id;
}

/** Best-effort integration fan-out — a failure here must never fail a check. */
async function dispatchIntegration(
  opts: ProcessOptions,
  ctx: {
    incidentId: string;
    organizationId: string;
    monitorId: string;
    monitorName: string;
    kind: "opened" | "resolved";
    /**
     * What the channel dispatch immediately above already covered. MUST come
     * from that call rather than be re-queried here: it has to describe the
     * deliveries that were actually recorded, or a config change in between
     * could suppress a subscription whose channel never sent.
     */
    claimedIntegrations?: ReadonlyMap<string, string>;
  },
): Promise<void> {
  if (!opts.integrations) return;
  try {
    await opts.integrations.dispatchIncident(ctx);
  } catch (err) {
    opts.logger?.warn(
      { monitorId: ctx.monitorId, incidentId: ctx.incidentId, err: err instanceof Error ? err.message : String(err) },
      "integration dispatch failed",
    );
  }
}

/**
 * Resolve the monitor's automatic incident. Conditional on it still being open
 * and holding the fingerprint: a person can resolve it in the API, which does
 * not take the monitor lock, and if they got there first their resolution
 * stands. True only for the call that resolved it. That call alone sends the
 * recovery notice, so there is one however many checks race here.
 *
 * `leftOpen` marks an incident found still open after its monitor was already
 * back up: its resolve was lost, so the time recorded here is late and the
 * timeline says so.
 */
async function resolveIncident(
  db: Db,
  monitorId: string,
  incident: OpenIncident,
  now: Date,
  leftOpen: boolean,
): Promise<boolean> {
  const durationSec = Math.max(0, Math.round((now.getTime() - incident.startedAt.getTime()) / 1000));
  const { count } = await db.incident.updateMany({
    where: { id: incident.id, fingerprint: downFingerprint(monitorId), status: { not: "RESOLVED" } },
    data: {
      status: "RESOLVED",
      resolvedAt: now,
      durationSec,
      // Free the dedupe key so a future outage can open a fresh incident.
      fingerprint: null,
    },
  });
  if (count === 0) return false;
  await addEvent(
    db,
    incident.id,
    "RESOLVED",
    leftOpen
      ? "Recovered. The monitor was already back up when this incident was found still open, so the recorded duration overstates the outage."
      : `Recovered after ${durationSec}s.`,
    now,
  );
  return true;
}

/**
 * Result-processing pipeline. For one check outcome it:
 *   1. records the raw CheckResult (append-only),
 *   2. advances the monitor state machine (UP/PENDING/DOWN/RECOVERING/MAINTENANCE)
 *      using failure/success thresholds,
 *   3. updates the monitor's denormalized state,
 *   4. opens/resolves the incident, appends timeline events, audits the change,
 *      and fans alerts out to the monitor's channels — deduplicating when the
 *      monitor is flapping (alert suppressed, incident still recorded).
 *
 * The database writes of steps 2–4 are one transaction. It takes a lock on the
 * monitor's row and works from the state as committed, not from the snapshot
 * the job loaded. That keeps a monitor's health and its incident in step:
 *
 *  - A failed incident write rolls the health change back with it. Recording
 *    UP and then failing to resolve used to strand the incident: every later
 *    check saw UP → UP and never resolved it, and the fingerprint it still
 *    held stopped the next outage from opening an incident or paging anyone.
 *    Now the job's retry, the next check, or a check after a worker restart
 *    still finds the monitor down and resolves the incident.
 *  - Checks of one monitor apply one at a time. A retry racing the next
 *    scheduled check, overlapping checks, or another region can no longer all
 *    resolve one incident, each sending its own recovery notice.
 *
 * Resolution is level-triggered: every check that leaves the monitor UP
 * resolves its open automatic incident, not only the DOWN → UP edge. So an
 * incident stranded before this transaction existed, or by a pause during an
 * outage and a resume after it, is resolved by the next healthy check.
 *
 * Notifications go out after the commit, and only from the check whose
 * transaction opened or resolved the incident.
 *
 * Maintenance windows with suppressAlerts force MAINTENANCE and skip incidents.
 * All writes carry the monitor's organizationId, preserving tenant isolation.
 */
export async function processCheckResult(
  prisma: PrismaClient,
  monitor: MonitorSnapshot,
  outcome: ProbeOutcome,
  opts: ProcessOptions,
): Promise<ProcessResult> {
  const now = opts.now ?? new Date();
  const status = outcome.status;
  const success = isSuccessStatus(status);
  const failure = !success;

  const inMaintenance = await isInMaintenance(prisma, monitor, now);

  // 1. raw result (firehose, append-only). An observation, so it stays even
  //    when the state step below fails and is retried.
  await prisma.checkResult.create({
    data: {
      organizationId: monitor.organizationId,
      monitorId: monitor.id,
      region: opts.region,
      status,
      statusCode: outcome.statusCode ?? null,
      responseMs: outcome.responseMs ?? null,
      errorType: outcome.errorType ?? null,
      errorMessage: outcome.errorMessage?.slice(0, MAX_ERR) ?? null,
      checkedAt: now,
    },
  });

  // 2–4. the state step: one transaction, under the monitor's row lock.
  const step = await prisma.$transaction(async (tx) => {
    const current = await lockMonitorState(tx, monitor);
    const open = await findOpenIncident(tx, monitor.id);

    // A success observed before the open incident began says nothing about
    // that incident. It comes from a check that was already under way when
    // the outage was detected (another region, an overlapping or delayed job)
    // and only reached this lock afterwards; applying it would resolve the
    // newer outage on evidence from before it. It stays recorded above, and
    // the next check decides.
    if (success && open && open.startedAt.getTime() > now.getTime()) {
      return { superseded: true as const, current };
    }

    const decision = transition({
      current: current.health,
      success,
      priorConsecutiveFailures: current.consecutiveFailures,
      priorConsecutiveSuccesses: current.consecutiveSuccesses,
      failureThreshold: monitor.failureThreshold,
      successThreshold: monitor.successThreshold,
      inMaintenance,
    });

    // 2. denormalized monitor state. Heartbeat freshness evals must NOT bump
    //    lastCheckedAt (that is the last *ping* time); pings pass isHeartbeatPing.
    const touchLastChecked = monitor.type !== "HEARTBEAT" || opts.isHeartbeatPing === true;
    await tx.monitor.update({
      where: { id: monitor.id },
      data: {
        health: decision.state,
        consecutiveFailures: decision.consecutiveFailures,
        consecutiveSuccesses: decision.consecutiveSuccesses,
        lastStatusCode: outcome.statusCode ?? null,
        lastResponseMs: outcome.responseMs ?? null,
        lastError: failure ? (outcome.errorMessage?.slice(0, MAX_ERR) ?? null) : null,
        ...(touchLastChecked ? { lastCheckedAt: now } : {}),
      },
    });

    // 3. incident lifecycle + timeline + audit. Alerts wait for the commit.
    let recoveredIncidentId: string | null = null;
    let openedIncidentId: string | null = null;
    let relapsedIncidentId: string | null = null;
    let flapping = false;
    let stillOpen = open;

    // An incident still open while the monitor already stood confirmed UP
    // lost its resolve: the outage it describes is over.
    const leftOpen = open !== null && (current.health === "UP" || current.health === "DEGRADED");

    if (open && (decision.state === "UP" || (leftOpen && decision.incident === "open"))) {
      if (await resolveIncident(tx, monitor.id, open, now, leftOpen)) {
        recoveredIncidentId = open.id;
        await writeAudit(tx, {
          organizationId: monitor.organizationId,
          actorType: "system",
          action: "incident.resolved",
          resourceType: "incident",
          resourceId: open.id,
          metadata: { monitorId: monitor.id, region: opts.region },
        });
      }
      // Resolved here, or by a person just before: no longer open either way.
      stillOpen = null;
    }

    if (decision.incident === "open") {
      // If an incident is still open (an outage that began before a
      // maintenance window or a pause), the outage goes on under it, as it
      // always has: no second incident, no second page.
      if (!stillOpen) {
        flapping = await detectFlapping(tx, monitor.id, now);
        openedIncidentId = await openIncident(tx, monitor, outcome, now);
        if (flapping) {
          // Alert deduplication: record the incident but suppress the notification.
          await addEvent(tx, openedIncidentId, "STATUS_CHANGED", "Flapping detected — alert suppressed.", now, {
            flapping: true,
          });
          await writeAudit(tx, {
            organizationId: monitor.organizationId,
            actorType: "system",
            action: "monitor.flapping",
            resourceType: "monitor",
            resourceId: monitor.id,
            metadata: { incidentId: openedIncidentId, region: opts.region },
          });
        } else {
          await writeAudit(tx, {
            organizationId: monitor.organizationId,
            actorType: "system",
            action: "incident.opened",
            resourceType: "incident",
            resourceId: openedIncidentId,
            metadata: { monitorId: monitor.id, region: opts.region, errorType: outcome.errorType ?? null },
          });
        }
      }
    } else if (decision.changed && decision.state === "DOWN" && stillOpen) {
      // RECOVERING → DOWN: the open incident persists; note the relapse.
      relapsedIncidentId = stillOpen.id;
      await addEvent(tx, stillOpen.id, "STATUS_CHANGED", "Still failing during recovery.", now);
    }

    return {
      superseded: false as const,
      current,
      decision,
      leftOpen,
      recoveredIncidentId,
      openedIncidentId,
      relapsedIncidentId,
      flapping,
    };
  }, STATE_STEP_TX);

  if (step.superseded) {
    opts.logger?.info(
      { monitorId: monitor.id, region: opts.region, status },
      "check observed before the open incident began — recorded, not applied",
    );
    const health = step.current.health;
    return {
      checkStatus: status,
      previousHealth: health,
      newHealth: health,
      state: toMonitorState(health),
      transition: null,
      inMaintenance,
      flapping: false,
      incidentId: null,
      recoveredIncidentId: null,
      alertsEnqueued: 0,
      superseded: true,
    };
  }

  // 5. notifications, now that the change is committed.
  const { decision, recoveredIncidentId, openedIncidentId, flapping } = step;
  let alertsEnqueued = 0;

  if (recoveredIncidentId) {
    if (step.leftOpen) {
      opts.logger?.warn(
        { monitorId: monitor.id, incidentId: recoveredIncidentId },
        "resolved an incident that was still open after its monitor recovered",
      );
    }
    const resolved = await opts.alerts?.dispatch({
      incidentId: recoveredIncidentId,
      organizationId: monitor.organizationId,
      monitorId: monitor.id,
      kind: "resolved",
    });
    alertsEnqueued += resolved?.enqueued ?? 0;
    await dispatchIntegration(opts, {
      incidentId: recoveredIncidentId,
      organizationId: monitor.organizationId,
      monitorId: monitor.id,
      monitorName: monitor.name,
      kind: "resolved",
      claimedIntegrations: resolved?.claims,
    });
    opts.logger?.info(
      { monitorId: monitor.id, incidentId: recoveredIncidentId, alertsEnqueued: resolved?.enqueued ?? 0 },
      "monitor recovered",
    );
  }

  if (openedIncidentId) {
    if (flapping) {
      opts.logger?.warn({ monitorId: monitor.id, incidentId: openedIncidentId }, "monitor flapping — alert suppressed");
    } else {
      // The monitor's bound channels are always paged immediately; an
      // escalation policy adds the timed human follow-up on top rather than
      // replacing it.
      //
      // This used to be either/or, which meant a monitor WITH a policy sent
      // nothing on the way down — while the resolve branch above has always
      // dispatched unconditionally. The result was a recovery notice for an
      // outage nobody was ever told about. Open now mirrors resolve.
      const opened = await opts.alerts?.dispatch({
        incidentId: openedIncidentId,
        organizationId: monitor.organizationId,
        monitorId: monitor.id,
        kind: "opened",
      });
      alertsEnqueued += opened?.enqueued ?? 0;
      if (monitor.escalationPolicyId && opts.escalation) {
        await opts.escalation.start({
          incidentId: openedIncidentId,
          organizationId: monitor.organizationId,
          monitorId: monitor.id,
          policyId: monitor.escalationPolicyId,
        });
      }
      // Integrations fan out on their own org-wide subscriptions, independent
      // of escalation and channel routing — EXCEPT where both routes reach the
      // same integration, which used to deliver one outage twice. The claims
      // from the dispatch above are what make that one delivery.
      // Best-effort: never fail a check.
      await dispatchIntegration(opts, {
        incidentId: openedIncidentId,
        organizationId: monitor.organizationId,
        monitorId: monitor.id,
        monitorName: monitor.name,
        kind: "opened",
        claimedIntegrations: opened?.claims,
      });
      opts.logger?.warn(
        { monitorId: monitor.id, incidentId: openedIncidentId, alertsEnqueued: opened?.enqueued ?? 0 },
        "monitor down",
      );
    }
  }

  return {
    checkStatus: status,
    previousHealth: step.current.health,
    newHealth: decision.state,
    state: decision.state,
    transition: openedIncidentId ? "down" : recoveredIncidentId ? "recovered" : null,
    inMaintenance,
    flapping,
    incidentId: openedIncidentId ?? recoveredIncidentId ?? step.relapsedIncidentId,
    recoveredIncidentId,
    alertsEnqueued,
    superseded: false,
  };
}

/**
 * Ingest a heartbeat ping (push-based). Records an UP check, stamps the ping
 * time, and recovers the monitor if it had gone overdue. Returns null when the
 * monitor doesn't exist or isn't a heartbeat.
 */
export async function recordHeartbeat(
  prisma: PrismaClient,
  monitorId: string,
  opts: { now?: Date; region?: ProbeRegion; alerts?: AlertDispatcher; logger?: PipelineLogger } = {},
): Promise<ProcessResult | null> {
  const now = opts.now ?? new Date();
  const row = await prisma.monitor.findFirst({
    where: { id: monitorId, type: "HEARTBEAT", deletedAt: null },
    include: { assertions: true },
  });
  if (!row) return null;

  const outcome: ProbeOutcome = { status: "UP", responseMs: 0, validations: [], attempts: 1 };
  return processCheckResult(prisma, toSnapshot(row as MonitorRow), outcome, {
    region: opts.region ?? DEFAULT_REGION,
    now,
    isHeartbeatPing: true,
    alerts: opts.alerts,
    logger: opts.logger,
  });
}

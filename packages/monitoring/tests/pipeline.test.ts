import { describe, expect, it } from "vitest";
import { processCheckResult, recordHeartbeat } from "../src/pipeline.js";
import type { ProbeOutcome } from "../src/index.js";
import { mockPrisma, snap, spyDispatcher, spyStatusNotices } from "./fixtures.js";

const down: ProbeOutcome = { status: "DOWN", responseMs: 0, errorType: "connect", errorMessage: "refused", validations: [], attempts: 1 };
const up: ProbeOutcome = { status: "UP", statusCode: 200, responseMs: 80, validations: [], attempts: 1 };

const REGION = "NA_EAST" as const;

describe("result pipeline — health state machine", () => {
  it("always records the raw check result with the org id", async () => {
    const { prisma, writes } = mockPrisma();
    await processCheckResult(prisma, snap(), up, { region: REGION });
    expect(writes.checkResults).toHaveLength(1);
    expect(writes.checkResults[0]).toMatchObject({ organizationId: "org_1", status: "UP", region: REGION });
  });

  it("holds UP below the failure threshold (no incident)", async () => {
    const { prisma, writes } = mockPrisma();
    const r = await processCheckResult(
      prisma,
      snap({ health: "UP", failureThreshold: 2, consecutiveFailures: 0 }),
      down,
      { region: REGION },
    );
    expect(r.transition).toBeNull();
    expect(r.newHealth).toBe("UP");
    expect(writes.incidentCreates).toHaveLength(0);
  });

  it("opens an incident, audits it, and dispatches an alert on a DOWN transition", async () => {
    const { prisma, writes } = mockPrisma();
    const { alerts, calls } = spyDispatcher();
    const r = await processCheckResult(
      prisma,
      snap({ health: "UP", failureThreshold: 2, consecutiveFailures: 1 }),
      down,
      { region: REGION, alerts },
    );
    expect(r.transition).toBe("down");
    expect(r.newHealth).toBe("DOWN");
    expect(writes.incidentCreates[0]).toMatchObject({ status: "OPEN", fingerprint: "mon_1:down" });
    expect(writes.audits[0]).toMatchObject({ action: "incident.opened", actorType: "system" });
    expect(calls).toEqual([
      { incidentId: "inc_1", organizationId: "org_1", monitorId: "mon_1", kind: "opened" },
    ]);
    expect(r.alertsEnqueued).toBe(1);
  });

  it("goes DOWN → RECOVERING below the success threshold, then UP resolves it", async () => {
    const openIncident = { id: "inc_1", startedAt: new Date(Date.now() - 60_000) };

    const recovering = mockPrisma({ openIncident });
    const r1 = await processCheckResult(
      recovering.prisma,
      snap({ health: "DOWN", successThreshold: 2, consecutiveSuccesses: 0 }),
      up,
      { region: REGION },
    );
    expect(r1.newHealth).toBe("RECOVERING");
    expect(r1.transition).toBeNull();
    expect(recovering.writes.incidentUpdates).toHaveLength(0);

    const recovered = mockPrisma({ openIncident });
    const { alerts, calls } = spyDispatcher();
    const r2 = await processCheckResult(
      recovered.prisma,
      snap({ health: "RECOVERING", successThreshold: 2, consecutiveSuccesses: 1 }),
      up,
      { region: REGION, alerts },
    );
    expect(r2.newHealth).toBe("UP");
    expect(r2.transition).toBe("recovered");
    expect(recovered.writes.incidentUpdates[0]?.data).toMatchObject({ status: "RESOLVED", fingerprint: null });
    expect(recovered.writes.audits[0]).toMatchObject({ action: "incident.resolved" });
    expect(calls[0]).toMatchObject({ kind: "resolved" });
  });

  it("records a relapse timeline event when RECOVERING falls back to DOWN", async () => {
    const { prisma, writes } = mockPrisma({ openIncident: { id: "inc_1", startedAt: new Date() } });
    const r = await processCheckResult(prisma, snap({ health: "RECOVERING" }), down, { region: REGION });
    expect(r.newHealth).toBe("DOWN");
    expect(r.transition).toBeNull(); // no new incident opened
    expect(writes.incidentCreates).toHaveLength(0);
    expect(writes.incidentEvents.some((e) => e.type === "STATUS_CHANGED")).toBe(true);
  });

  it("suppresses incidents during a maintenance window", async () => {
    const { prisma, writes } = mockPrisma({ maintenance: true });
    const { alerts, calls } = spyDispatcher();
    const r = await processCheckResult(prisma, snap({ health: "UP", failureThreshold: 1 }), down, {
      region: REGION,
      alerts,
    });
    expect(r.inMaintenance).toBe(true);
    expect(r.newHealth).toBe("MAINTENANCE");
    expect(r.transition).toBeNull();
    expect(writes.incidentCreates).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe("alert deduplication — flapping", () => {
  it("records the incident but suppresses the alert when flapping", async () => {
    const { prisma, writes } = mockPrisma({ incidentCount: 5 }); // >= FLAP_THRESHOLD
    const { alerts, calls } = spyDispatcher();
    const r = await processCheckResult(prisma, snap({ health: "UP", failureThreshold: 1 }), down, {
      region: REGION,
      alerts,
    });
    expect(r.flapping).toBe(true);
    expect(writes.incidentCreates).toHaveLength(1); // still tracked
    expect(calls).toHaveLength(0); // alert deduplicated
    expect(writes.audits[0]).toMatchObject({ action: "monitor.flapping" });
    expect(writes.incidentEvents.some((e) => e.metadata && (e.metadata as { flapping?: boolean }).flapping)).toBe(true);
  });

  it("alerts normally when not flapping", async () => {
    const { prisma } = mockPrisma({ incidentCount: 1 });
    const { alerts, calls } = spyDispatcher();
    await processCheckResult(prisma, snap({ health: "UP", failureThreshold: 1 }), down, { region: REGION, alerts });
    expect(calls).toHaveLength(1);
  });
});

describe("heartbeat handling", () => {
  it("does not stamp lastCheckedAt on a scheduled freshness eval", async () => {
    const { prisma, writes } = mockPrisma();
    await processCheckResult(prisma, snap({ type: "HEARTBEAT" }), down, { region: REGION });
    expect(writes.monitorUpdates[0]).not.toHaveProperty("lastCheckedAt");
  });

  it("recordHeartbeat stamps the ping time and recovers an overdue monitor", async () => {
    const row = {
      id: "mon_1",
      organizationId: "org_1",
      name: "Cron",
      type: "HEARTBEAT",
      url: null,
      host: null,
      port: null,
      httpMethod: null,
      requestHeaders: null,
      requestBody: null,
      expectedStatus: null,
      keyword: null,
      keywordInverted: false,
      followRedirects: false,
      verifySsl: false,
      timeoutSeconds: 30,
      retries: 0,
      intervalSeconds: 300,
      failureThreshold: 1,
      successThreshold: 1,
      health: "DOWN",
      consecutiveFailures: 3,
      consecutiveSuccesses: 0,
      lastCheckedAt: null,
      assertions: [],
    };
    const { prisma, writes } = mockPrisma({
      monitorRow: row,
      openIncident: { id: "inc_1", startedAt: new Date(Date.now() - 120_000) },
    });

    const result = await recordHeartbeat(prisma, "mon_1");
    expect(result?.transition).toBe("recovered");
    expect(writes.monitorUpdates[0]).toHaveProperty("lastCheckedAt");
    expect(writes.checkResults[0]).toMatchObject({ status: "UP" });
  });

  it("recordHeartbeat returns null for an unknown monitor", async () => {
    const { prisma } = mockPrisma({ monitorRow: null });
    expect(await recordHeartbeat(prisma, "missing")).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Phase 2: escalation no longer suppresses the down-alert
// ═══════════════════════════════════════════════════════════════════════════

describe("escalation and alert dispatch on open", () => {
  function spyEscalation() {
    const started: Array<{ incidentId: string; policyId: string }> = [];
    return {
      started,
      escalation: {
        start: async (ctx: { incidentId: string; policyId: string }) => {
          started.push(ctx);
          return true;
        },
      },
    };
  }

  // The regression this phase exists to fix: a monitor WITH an escalation
  // policy used to take an either/or branch that skipped alerts.dispatch on
  // open, while resolve dispatched unconditionally — so the only message a
  // customer ever received for such a monitor was "recovered".
  it("dispatches to bound channels AND starts escalation when a policy is set", async () => {
    const { prisma } = mockPrisma();
    const { alerts, calls } = spyDispatcher();
    const { escalation, started } = spyEscalation();

    const r = await processCheckResult(
      prisma,
      snap({ health: "UP", failureThreshold: 2, consecutiveFailures: 1, escalationPolicyId: "pol_1" }),
      down,
      { region: REGION, alerts, escalation },
    );

    expect(r.transition).toBe("down");
    expect(calls).toEqual([
      { incidentId: "inc_1", organizationId: "org_1", monitorId: "mon_1", kind: "opened" },
    ]);
    expect(started).toEqual([
      { incidentId: "inc_1", organizationId: "org_1", monitorId: "mon_1", policyId: "pol_1" },
    ]);
    expect(r.alertsEnqueued).toBe(1);
  });

  it("still dispatches on open when no policy is set", async () => {
    const { prisma } = mockPrisma();
    const { alerts, calls } = spyDispatcher();
    const { escalation, started } = spyEscalation();

    await processCheckResult(
      prisma,
      snap({ health: "UP", failureThreshold: 2, consecutiveFailures: 1, escalationPolicyId: null }),
      down,
      { region: REGION, alerts, escalation },
    );

    expect(calls).toHaveLength(1);
    expect(started).toHaveLength(0);
  });

  // Open and resolve must be symmetric — resolve has always dispatched.
  it("dispatches on resolve for a monitor with a policy", async () => {
    const { prisma } = mockPrisma({ openIncident: { id: "inc_1", startedAt: new Date(Date.now() - 60_000) } });
    const { alerts, calls } = spyDispatcher();

    await processCheckResult(
      prisma,
      snap({ health: "RECOVERING", successThreshold: 1, consecutiveSuccesses: 0, escalationPolicyId: "pol_1" }),
      up,
      { region: REGION, alerts },
    );

    expect(calls).toEqual([
      { incidentId: "inc_1", organizationId: "org_1", monitorId: "mon_1", kind: "resolved" },
    ]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Automatic public notices (opt-in per status page; the publisher decides
// which pages). The pipeline's job: call it on the right transitions, never
// for flapping, again on a duplicate open, and never let it fail a check.
// ═══════════════════════════════════════════════════════════════════════════

describe("automatic status notices", () => {
  const heartbeatRow = (over: Record<string, unknown> = {}) => ({
    ...snap({ type: "HEARTBEAT", url: null, health: "DOWN", consecutiveFailures: 3 }),
    ...over,
  });

  it("publishes when an incident opens — after the responders are alerted", async () => {
    const order: string[] = [];
    const { prisma } = mockPrisma();
    const { alerts, calls: alertCalls } = spyDispatcher();
    const spyAlerts = { ...alerts, dispatch: async (ctx: Parameters<typeof alerts.dispatch>[0]) => {
      order.push("alert");
      return alerts.dispatch(ctx);
    } };
    const { statusNotices, calls } = spyStatusNotices({ order });
    const r = await processCheckResult(prisma, snap({ health: "UP" }), down, {
      region: REGION,
      alerts: spyAlerts,
      statusNotices,
    });
    expect(r.transition).toBe("down");
    expect(alertCalls).toHaveLength(1);
    expect(calls).toEqual([{ kind: "opened", incidentId: "inc_1" }]);
    expect(order).toEqual(["alert", "notice:opened"]);
  });

  it("resolves when the incident resolves", async () => {
    const { prisma } = mockPrisma({ openIncident: { id: "inc_1", startedAt: new Date(Date.now() - 60_000) } });
    const { statusNotices, calls } = spyStatusNotices();
    const r = await processCheckResult(prisma, snap({ health: "DOWN" }), up, { region: REGION, statusNotices });
    expect(r.transition).toBe("recovered");
    expect(calls).toEqual([{ kind: "resolved", incidentId: "inc_1" }]);
  });

  it("publishes nothing for a flapping monitor (the incident is still recorded)", async () => {
    const { prisma, writes } = mockPrisma({ incidentCount: 5 });
    const { statusNotices, calls } = spyStatusNotices();
    const r = await processCheckResult(prisma, snap({ health: "UP" }), down, { region: REGION, statusNotices });
    expect(r.flapping).toBe(true);
    expect(writes.incidentCreates).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it("publishes nothing during maintenance (no incident opens)", async () => {
    const { prisma } = mockPrisma({ maintenance: true });
    const { statusNotices, calls } = spyStatusNotices();
    await processCheckResult(prisma, snap({ health: "UP" }), down, { region: REGION, statusNotices });
    expect(calls).toHaveLength(0);
  });

  it("on a duplicate open (another region, or an outage that outlived a pause) re-asserts the existing incident's notice without re-alerting", async () => {
    const { prisma, writes } = mockPrisma({
      incidentCreateConflict: true,
      openIncident: { id: "inc_existing", startedAt: new Date(Date.now() - 5_000) },
    });
    const { alerts, calls: alertCalls } = spyDispatcher();
    const { statusNotices, calls } = spyStatusNotices();
    const r = await processCheckResult(prisma, snap({ health: "UP" }), down, { region: REGION, alerts, statusNotices });
    expect(r.transition).toBeNull(); // this event did not open it
    expect(writes.incidentCreates).toHaveLength(0);
    expect(alertCalls).toHaveLength(0);
    // The publisher is idempotent, so the colliding check can make sure the
    // open incident's notice exists without writing a second one.
    expect(calls).toEqual([{ kind: "opened", incidentId: "inc_existing" }]);
  });

  it("never fails the check when publishing fails", async () => {
    const { prisma, writes } = mockPrisma();
    const { statusNotices, calls } = spyStatusNotices({ fail: true });
    const r = await processCheckResult(prisma, snap({ health: "UP" }), down, { region: REGION, statusNotices });
    expect(r.transition).toBe("down");
    expect(writes.incidentCreates).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  // An earlier check opened the incident and saved the monitor down: what
  // every later check of the outage, and a retry of the opening job, loads.
  const existing = () => ({ id: "inc_existing", startedAt: new Date(Date.now() - 5_000) });

  it("asks again for the opening notice when the monitor is already down under its incident, without re-alerting", async () => {
    const { prisma, writes } = mockPrisma({ openIncident: existing() });
    const { alerts, calls: alertCalls } = spyDispatcher();
    const { statusNotices, calls } = spyStatusNotices();
    const warnings: string[] = [];
    const logger = { info: () => undefined, warn: (_: unknown, message: string) => void warnings.push(message) };
    const r = await processCheckResult(prisma, snap({ health: "DOWN", consecutiveFailures: 1 }), down, {
      region: REGION,
      alerts,
      statusNotices,
      logger,
    });
    expect(r).toMatchObject({ transition: null, newHealth: "DOWN", incidentId: null });
    expect(writes.incidentCreates).toHaveLength(0);
    expect(alertCalls).toHaveLength(0);
    // The publisher is idempotent; calling it again is how a later check
    // repairs a notice the opening check failed to write.
    expect(calls).toEqual([{ kind: "opened", incidentId: "inc_existing" }]);
    // The spy reports one notice written: logged as a repair.
    expect(warnings).toContain("published an opening status notice that an earlier check missed");
  });

  it("asks again on every check while the outage goes on, never alerting again", async () => {
    const { prisma } = mockPrisma({ openIncident: existing() });
    const { alerts, calls: alertCalls } = spyDispatcher();
    const { statusNotices, calls } = spyStatusNotices();
    for (let i = 0; i < 3; i++) {
      await processCheckResult(prisma, snap({ health: "DOWN", consecutiveFailures: 4 + i }), down, {
        region: REGION,
        alerts,
        statusNotices,
      });
    }
    expect(calls).toEqual(Array(3).fill({ kind: "opened", incidentId: "inc_existing" }));
    expect(alertCalls).toHaveLength(0);
  });

  it("asks again after a relapse, alongside the relapse event", async () => {
    const { prisma, writes } = mockPrisma({ openIncident: existing() });
    const { alerts, calls: alertCalls } = spyDispatcher();
    const { statusNotices, calls } = spyStatusNotices();
    const r = await processCheckResult(prisma, snap({ health: "RECOVERING" }), down, { region: REGION, alerts, statusNotices });
    expect(r).toMatchObject({ newHealth: "DOWN", transition: null, incidentId: "inc_existing" });
    expect(writes.incidentEvents.some((e) => e.type === "STATUS_CHANGED")).toBe(true);
    expect(alertCalls).toHaveLength(0);
    expect(calls).toEqual([{ kind: "opened", incidentId: "inc_existing" }]);
  });

  it("never fails the check when asking again fails", async () => {
    const { prisma, writes } = mockPrisma({ openIncident: existing() });
    const { statusNotices, calls } = spyStatusNotices({ fail: true });
    const r = await processCheckResult(prisma, snap({ health: "DOWN", consecutiveFailures: 1 }), down, {
      region: REGION,
      statusNotices,
    });
    expect(r).toMatchObject({ transition: null, newHealth: "DOWN" });
    expect(writes.monitorUpdates).toHaveLength(1);
    expect(calls).toEqual([{ kind: "opened", incidentId: "inc_existing" }]);
  });

  it("asks nothing while the monitor recovers, under maintenance, or with no incident open", async () => {
    const { statusNotices, calls } = spyStatusNotices();
    const recovering = mockPrisma({ openIncident: existing() });
    const r = await processCheckResult(recovering.prisma, snap({ health: "DOWN", successThreshold: 2 }), up, {
      region: REGION,
      statusNotices,
    });
    expect(r.newHealth).toBe("RECOVERING");

    const maintenance = mockPrisma({ maintenance: true, openIncident: existing() });
    const m = await processCheckResult(maintenance.prisma, snap({ health: "DOWN" }), down, { region: REGION, statusNotices });
    expect(m.newHealth).toBe("MAINTENANCE");

    const none = mockPrisma({ openIncident: null });
    const n = await processCheckResult(none.prisma, snap({ health: "DOWN", consecutiveFailures: 1 }), down, {
      region: REGION,
      statusNotices,
    });
    expect(n.newHealth).toBe("DOWN");
    expect(calls).toHaveLength(0);
  });

  it("looks up no incident for a still-down check when no publisher is configured", async () => {
    const { prisma } = mockPrisma({ openIncident: existing() });
    const incident = (prisma as unknown as { incident: { findFirst: (...args: unknown[]) => Promise<unknown> } }).incident;
    const findFirst = incident.findFirst;
    let lookups = 0;
    incident.findFirst = async (...args: unknown[]) => {
      lookups++;
      return findFirst(...args);
    };
    const r = await processCheckResult(prisma, snap({ health: "DOWN", consecutiveFailures: 1 }), down, { region: REGION });
    expect(r.newHealth).toBe("DOWN");
    expect(lookups).toBe(0);
  });

  it("recordHeartbeat resolves the notice of the outage a ping ends", async () => {
    const { prisma } = mockPrisma({
      monitorRow: heartbeatRow(),
      openIncident: { id: "inc_hb", startedAt: new Date(Date.now() - 120_000) },
    });
    const { statusNotices, calls } = spyStatusNotices();
    const result = await recordHeartbeat(prisma, "mon_1", { statusNotices });
    expect(result?.transition).toBe("recovered");
    expect(calls).toEqual([{ kind: "resolved", incidentId: "inc_hb" }]);
  });
});

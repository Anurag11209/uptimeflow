import { describe, expect, it } from "vitest";
import { processCheckResult } from "../src/pipeline.js";
import type { ProbeOutcome } from "../src/index.js";
import { mockPrisma, snap, spyDispatcher, type FakeMaintenanceWindow } from "./fixtures.js";

/**
 * Regression: deleting a maintenance window is a soft delete, and the check
 * pipeline's query did not look at `deletedAt`. A deleted window kept
 * suppressing incidents and alerts for its monitors until its end time, while
 * the API and the dashboard no longer showed it — alerting was switched off
 * with nothing on screen to explain it or turn it back on.
 *
 * Each case stores windows and lets the pipeline's own query select from them.
 */

const NOW = new Date("2026-12-15T12:00:00.000Z");
const HOUR = 3_600_000;
const REGION = "NA_EAST" as const;

const down: ProbeOutcome = {
  status: "DOWN",
  responseMs: 0,
  errorType: "connect",
  errorMessage: "refused",
  validations: [],
  attempts: 1,
};

/** A window covering NOW for the default monitor (`mon_1` in `org_1`). */
const window = (over: Partial<FakeMaintenanceWindow> = {}): FakeMaintenanceWindow => ({
  id: "mw_1",
  organizationId: "org_1",
  monitorIds: ["mon_1"],
  startsAt: new Date(NOW.getTime() - HOUR),
  endsAt: new Date(NOW.getTime() + 365 * 24 * HOUR),
  suppressAlerts: true,
  deletedAt: null,
  ...over,
});

/** A monitor that is UP fails one check with a failure threshold of one. */
async function failingCheck(maintenanceWindows: FakeMaintenanceWindow[]) {
  const { prisma, writes } = mockPrisma({ maintenanceWindows });
  const { alerts, calls } = spyDispatcher();
  const result = await processCheckResult(prisma, snap({ health: "UP", failureThreshold: 1 }), down, {
    region: REGION,
    alerts,
    now: NOW,
  });
  return { result, incidents: writes.incidentCreates.length, alerts: calls.length };
}

const SILENCED = { health: "MAINTENANCE", inMaintenance: true, incidents: 0, alerts: 0 };
const ALERTED = { health: "DOWN", inMaintenance: false, incidents: 1, alerts: 1 };

async function outcomeWith(maintenanceWindows: FakeMaintenanceWindow[]) {
  const { result, incidents, alerts } = await failingCheck(maintenanceWindows);
  return { health: result.newHealth, inMaintenance: result.inMaintenance, incidents, alerts };
}

describe("alert suppression by maintenance windows", () => {
  it("is on while a window covers the monitor", async () => {
    expect(await outcomeWith([window()])).toEqual(SILENCED);
  });

  it("is off once that window has been deleted", async () => {
    const deleted = window({ deletedAt: new Date(NOW.getTime() - 60_000) });

    expect(await outcomeWith([deleted])).toEqual(ALERTED);
  });

  it("is off for a deleted window however long it was scheduled to run", async () => {
    // The long-lived case: created for ten years, deleted a minute later.
    const deleted = window({
      endsAt: new Date(NOW.getTime() + 10 * 365 * 24 * HOUR),
      deletedAt: new Date(NOW.getTime() - 59 * 60_000),
    });

    expect(await outcomeWith([deleted])).toEqual(ALERTED);
  });

  it("stays on when a deleted window overlaps one that still exists", async () => {
    const deleted = window({ id: "mw_old", deletedAt: new Date(NOW.getTime() - 60_000) });

    expect(await outcomeWith([deleted, window({ id: "mw_live" })])).toEqual(SILENCED);
  });

  it("is off for a window that belongs to another organization", async () => {
    expect(await outcomeWith([window({ organizationId: "org_2" })])).toEqual(ALERTED);
  });

  it("is off outside the window, for other monitors, and when the window does not suppress", async () => {
    const ended = window({ endsAt: new Date(NOW.getTime() - 1) });
    const notStarted = window({ startsAt: new Date(NOW.getTime() + 1) });
    const otherMonitor = window({ monitorIds: ["mon_2"] });
    const informational = window({ suppressAlerts: false });

    for (const w of [ended, notStarted, otherMonitor, informational]) {
      expect(await outcomeWith([w]), w.id).toEqual(ALERTED);
    }
  });

  it("is off when there are no windows at all", async () => {
    expect(await outcomeWith([])).toEqual(ALERTED);
  });
});

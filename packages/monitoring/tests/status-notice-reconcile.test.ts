import { describe, expect, it } from "vitest";
import type { Job } from "bullmq";
import {
  STATUS_NOTICE_RECONCILE_INTERVAL_MS,
  STATUS_NOTICE_RECONCILE_JOB_NAME,
  STATUS_NOTICE_RECONCILE_SCHEDULER_ID,
  createStatusNoticeReconcileProcessor,
  createStatusNoticeReconcileScheduler,
  type StatusNoticeReconcileJobData,
  type StatusNoticeReconcileResult,
  type StatusNoticeReconcileSchedulableQueue,
  type StatusNoticeReconciler,
} from "../src/index.js";

/*
 * The reconciliation itself (what it resolves and what it leaves to people) is
 * covered against PostgreSQL in status-notices.db.test.ts. These cover how the
 * worker runs it.
 */

const job = {} as Job<StatusNoticeReconcileJobData>;

function fakeQueue() {
  const calls: Array<{ id: string; repeat: { every: number }; template: { name: string; data: unknown } }> = [];
  const queue: StatusNoticeReconcileSchedulableQueue = {
    upsertJobScheduler: async (id, repeat, template) => {
      calls.push({ id, repeat, template });
      return undefined;
    },
  };
  return { queue, calls };
}

function fakeReconciler(results: Array<StatusNoticeReconcileResult | Error>) {
  let passes = 0;
  const reconciler: StatusNoticeReconciler = {
    async reconcile(options) {
      expect(options).toBeUndefined(); // the worker reconciles every page
      const next = results[passes++];
      if (next instanceof Error) throw next;
      return next!;
    },
  };
  return { reconciler, passes: () => passes };
}

function spyLogger() {
  const lines: Array<{ payload: Record<string, unknown>; message: string }> = [];
  const logger = { info: (payload: Record<string, unknown>, message: string) => void lines.push({ payload, message }) };
  return { lines, logger };
}

const nothing: StatusNoticeReconcileResult = { resolved: 0, alreadyDone: 0, leftToPeople: 0, failed: 0 };

describe("status notice reconcile processor", () => {
  it("runs one pass per job and stays quiet when there was nothing to do", async () => {
    const { reconciler, passes } = fakeReconciler([nothing, { ...nothing, alreadyDone: 1, leftToPeople: 2 }]);
    const { logger, lines } = spyLogger();
    const process = createStatusNoticeReconcileProcessor({ reconciler, logger });

    await expect(process(job)).resolves.toEqual(nothing);
    await expect(process(job)).resolves.toEqual({ ...nothing, alreadyDone: 1, leftToPeople: 2 });
    expect(passes()).toBe(2);
    expect(lines).toHaveLength(0);
  });

  it("logs the notices it resolved, since each is a recovery whose own resolution was lost", async () => {
    const { reconciler } = fakeReconciler([{ ...nothing, resolved: 2 }]);
    const { logger, lines } = spyLogger();

    await expect(createStatusNoticeReconcileProcessor({ reconciler, logger })(job)).resolves.toMatchObject({ resolved: 2 });
    expect(lines).toEqual([{ payload: { ...nothing, resolved: 2 }, message: "status notices reconciled" }]);
  });

  it("fails the job when a notice could not be resolved, after logging what the pass did", async () => {
    const { reconciler } = fakeReconciler([{ ...nothing, resolved: 1, failed: 1 }]);
    const { logger, lines } = spyLogger();

    await expect(createStatusNoticeReconcileProcessor({ reconciler, logger })(job)).rejects.toThrow(
      /1 automatic status notice\(s\) could not be resolved/,
    );
    expect(lines.map((l) => l.payload)).toEqual([{ ...nothing, resolved: 1, failed: 1 }]);
  });

  it("propagates a pass that could not run at all (e.g. the database is unreachable)", async () => {
    const { reconciler } = fakeReconciler([new Error("Can't reach database server")]);
    await expect(createStatusNoticeReconcileProcessor({ reconciler })(job)).rejects.toThrow("Can't reach database server");
  });
});

describe("status notice reconcile scheduler", () => {
  it("registers one repeatable pass a minute under a stable id", async () => {
    const { queue, calls } = fakeQueue();
    await createStatusNoticeReconcileScheduler({ queue }).ensure();
    expect(calls).toEqual([
      {
        id: STATUS_NOTICE_RECONCILE_SCHEDULER_ID,
        repeat: { every: STATUS_NOTICE_RECONCILE_INTERVAL_MS },
        template: { name: STATUS_NOTICE_RECONCILE_JOB_NAME, data: {} },
      },
    ]);
    expect(STATUS_NOTICE_RECONCILE_INTERVAL_MS).toBe(60_000);
  });

  it("uses the same id across replicas, so N workers converge on one schedule", async () => {
    const { queue, calls } = fakeQueue();
    const scheduler = createStatusNoticeReconcileScheduler({ queue, intervalMs: 30_000 });
    await scheduler.ensure();
    await scheduler.ensure();
    expect(new Set(calls.map((c) => c.id)).size).toBe(1);
    expect(calls.every((c) => c.repeat.every === 30_000)).toBe(true);
  });

  it("uses an id BullMQ accepts as a custom job id (no ':')", () => {
    // BullMQ rejects custom ids containing ':' (see the subscriber email job ids
    // in this change); keep the scheduler's id clear of that rule too.
    expect(STATUS_NOTICE_RECONCILE_SCHEDULER_ID).not.toContain(":");
  });
});

import { Queue, type Job } from "bullmq";
import type { Redis } from "ioredis";
import type { StatusNoticeReconcileResult, StatusNoticeReconciler } from "./status-notices.js";

/*
 * Runs the automatic-notice reconciler (createStatusNoticeReconciler) on a
 * fixed cadence. Queue-driven like the daily-stat rollup, so N worker replicas
 * still produce one pass per tick (BullMQ dedupes job schedulers by id), and a
 * pass survives a worker restart: the schedule lives in Redis, the work is read
 * from the database.
 */

export const STATUS_NOTICE_RECONCILE_QUEUE_NAME = "status-notice-reconcile";
export const STATUS_NOTICE_RECONCILE_JOB_NAME = "reconcile";
/** Stable id, so every replica converges on one schedule. */
export const STATUS_NOTICE_RECONCILE_SCHEDULER_ID = "status-notices-reconcile";
/**
 * Tick cadence. With the reconciler's 30 s grace, a notice whose resolution the
 * recovery missed is resolved about 30–90 s after the monitor recovered.
 */
export const STATUS_NOTICE_RECONCILE_INTERVAL_MS = 60_000;

/** A pass takes no input: it reads its work from the database. */
export type StatusNoticeReconcileJobData = Record<string, never>;

export type StatusNoticeReconcileQueue = Queue<StatusNoticeReconcileJobData>;

export function createStatusNoticeReconcileQueue(connection: Redis): StatusNoticeReconcileQueue {
  return new Queue<StatusNoticeReconcileJobData>(STATUS_NOTICE_RECONCILE_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      // No retries of a pass: the next tick is the retry, and it re-reads
      // everything from the database.
      attempts: 1,
      removeOnComplete: { age: 3_600, count: 100 },
      removeOnFail: { age: 7 * 24 * 3_600 },
    },
  });
}

export interface StatusNoticeReconcileLogger {
  info(payload: Record<string, unknown>, message: string): void;
}

/**
 * One pass. Quiet when there was nothing to do; a pass that resolved something
 * logs it, since each one is a recovery whose own resolution was lost. When a
 * notice could not be resolved, the job fails after every other candidate was
 * tried, so it shows as a failed job and in the worker's log; the next tick
 * tries again.
 */
export function createStatusNoticeReconcileProcessor(deps: {
  reconciler: StatusNoticeReconciler;
  logger?: StatusNoticeReconcileLogger;
}) {
  return async (_job: Job<StatusNoticeReconcileJobData>): Promise<StatusNoticeReconcileResult> => {
    const result = await deps.reconciler.reconcile();
    if (result.resolved > 0 || result.failed > 0) deps.logger?.info({ ...result }, "status notices reconciled");
    if (result.failed > 0) {
      throw new Error(`${result.failed} automatic status notice(s) could not be resolved; the next pass retries`);
    }
    return result;
  };
}

/** Structural subset of a BullMQ Queue the scheduler needs (keeps it testable). */
export interface StatusNoticeReconcileSchedulableQueue {
  upsertJobScheduler(
    jobSchedulerId: string,
    repeat: { every: number },
    template: { name: string; data: StatusNoticeReconcileJobData },
  ): Promise<unknown>;
}

/** Registers the repeatable pass; safe to call from every replica (one schedule results). */
export function createStatusNoticeReconcileScheduler(deps: {
  queue: StatusNoticeReconcileSchedulableQueue;
  /** Default STATUS_NOTICE_RECONCILE_INTERVAL_MS. */
  intervalMs?: number;
  logger?: StatusNoticeReconcileLogger;
}) {
  const intervalMs = deps.intervalMs ?? STATUS_NOTICE_RECONCILE_INTERVAL_MS;
  return {
    async ensure(): Promise<void> {
      await deps.queue.upsertJobScheduler(
        STATUS_NOTICE_RECONCILE_SCHEDULER_ID,
        { every: intervalMs },
        { name: STATUS_NOTICE_RECONCILE_JOB_NAME, data: {} },
      );
      deps.logger?.info({ intervalMs }, "status notice reconciliation scheduled");
    },
  };
}

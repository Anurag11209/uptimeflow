import { Queue } from "bullmq";
import type { Redis } from "ioredis";

export const ALERT_QUEUE_NAME = "monitor-alerts";
export const ALERT_JOB_NAME = "deliver";
/**
 * Operator-triggered "send me a test alert" job.
 *
 * Deliberately the same queue, connection, worker and transport map as a real
 * alert rather than a side channel: the question a test button answers is
 * "would an outage actually reach us?", and that is only a true answer if the
 * test travels the path an outage travels. A test that bypassed the queue
 * could pass while the worker was dead.
 */
export const ALERT_TEST_JOB_NAME = "deliver-test";

/** Incident transitions. Deliberately excludes "test" so a real dispatch cannot claim to be one. */
export type AlertKind = "opened" | "resolved";

/**
 * What a queued alert job can be. Widens AlertKind with the operator-triggered
 * channel test, so the job on the queue is self-describing — a test job used to
 * carry `kind: "opened"`, which is misleading data to debug a stuck queue with.
 */
export type AlertJobKind = AlertKind | "test";

/** One notification delivery to dispatch (a single channel for one incident). */
export interface AlertJobData {
  deliveryId: string;
  /** Null for a channel test send, which deliberately has no incident. */
  incidentId: string | null;
  channelId: string;
  organizationId: string;
  kind: AlertJobKind;
}

export type AlertQueue = Queue<AlertJobData>;

export function createAlertQueue(connection: Redis): AlertQueue {
  return new Queue<AlertJobData>(ALERT_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      // Real send retries with backoff; the delivery row tracks attempts/state.
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: { age: 3_600, count: 1_000 },
      removeOnFail: { age: 7 * 24 * 3_600 },
    },
  });
}

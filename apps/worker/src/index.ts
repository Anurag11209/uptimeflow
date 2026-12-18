/**
 * Queue consumer process.
 *
 * Runs the Phase 1 transactional-email worker and the Phase 2 monitoring
 * engine in one process: a Scheduler that turns the monitor table into
 * repeatable BullMQ checks, plus one check Worker per probe region. All are
 * independent BullMQ Workers, so the process scales horizontally and a region
 * can be split into its own deployment unchanged.
 */
import { Worker } from "bullmq";
import { pino } from "pino";
import { createPrisma, type ProbeRegion } from "@backend-uptime/db";
import {
  ALERT_QUEUE_NAME,
  ESCALATION_QUEUE_NAME,
  PROBE_REGIONS,
  ROLLUP_QUEUE_NAME,
  checkQueueName,
  createAlertDispatcher,
  createAlertProcessor,
  createAlertQueue,
  createCheckProcessor,
  createCheckQueues,
  createEscalationProcessor,
  createEscalationQueue,
  createEscalationStarter,
  createIntegrationDispatcher,
  createIntegrationProcessor,
  createIntegrationQueue,
  createQueueConnection as createMonitorConnection,
  createRollupProcessor,
  createRollupQueue,
  createRollupScheduler,
  createScheduler,
  createStatusNoticeEmailNotifier,
  createStatusNoticePublisher,
  createStatusNoticeReconcileProcessor,
  createStatusNoticeReconcileQueue,
  createStatusNoticeReconcileScheduler,
  createStatusNoticeReconciler,
  discordAlertTransport,
  msTeamsAlertTransport,
  slackAlertTransport,
  telegramAlertTransport,
  webhookAlertTransport,
  INTEGRATION_QUEUE_NAME,
  STATUS_NOTICE_RECONCILE_QUEUE_NAME,
  type AlertJobData,
  type CheckJobData,
  type EscalationJobData,
  type IntegrationJobData,
  type RollupJobData,
  type SchedulableQueue,
  type StatusNoticeReconcileJobData,
} from "@backend-uptime/monitoring";
import {
  QUEUE_NAMES,
  createEmailProcessor,
  createEmailProvider,
  createEmailQueue,
  createEmailSender,
  createQueueConnection,
  emailSenderFromProvider,
  loggingEmailMetrics,
  type EmailJob,
  type EmailProvider,
} from "@backend-uptime/notifications";
import type { EmailConfig } from "@backend-uptime/config/email";
import { emailAlertTransport } from "./email-transport.js";
import { emailResponderNotifier } from "./responder-notifier.js";
import { parseEnv } from "./env.js";

const env = parseEnv(process.env);
const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: env.OTEL_SERVICE_NAME },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
});

const closers: Array<() => Promise<unknown>> = [];

// ───────────────────────────── Email provider ───────────────────────────────
const emailConfig: EmailConfig = {
  region: env.AWS_REGION,
  accessKeyId: env.AWS_ACCESS_KEY_ID,
  secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  from: env.EMAIL_FROM,
  maxRetries: env.EMAIL_MAX_RETRIES,
  hasStaticCredentials: Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
};
const emailMetrics = loggingEmailMetrics(logger);

// SES provider used to build the sender when EMAIL_PROVIDER=ses. Note this
// falls back to the logging provider otherwise, which is why nothing that must
// actually deliver may use it directly — see email-transport.ts.
const emailProvider: EmailProvider = createEmailProvider({
  config: emailConfig,
  kind: env.EMAIL_PROVIDER === "ses" ? "ses" : "logging",
  logger,
  metrics: emailMetrics,
});

// ───────────────────────────── Email worker ─────────────────────────────────
const sender =
  env.EMAIL_PROVIDER === "ses"
    ? emailSenderFromProvider(emailProvider)
    : createEmailSender({
        provider: env.EMAIL_PROVIDER,
        from: env.EMAIL_FROM,
        resendApiKey: env.RESEND_API_KEY,
        smtpUrl: env.SMTP_URL,
      });

const emailConnection = createQueueConnection(env.REDIS_URL);
const emailWorker = new Worker<EmailJob>(QUEUE_NAMES.email, createEmailProcessor({ sender, logger }), {
  connection: emailConnection,
  concurrency: env.WORKER_CONCURRENCY,
  stalledInterval: 30_000,
  maxStalledCount: 2,
});
emailWorker.on("ready", () => logger.info({ queue: QUEUE_NAMES.email }, "worker ready"));
emailWorker.on("failed", (job, err) =>
  logger.error(
    { jobId: job?.id, template: job?.data.template, attempts: job?.attemptsMade, err: err.message },
    "email job failed",
  ),
);
emailWorker.on("error", (err) => logger.error({ err }, "email worker error"));
closers.push(async () => {
  await emailWorker.close();
  await emailConnection.quit().catch(() => emailConnection.disconnect());
});

// ───────────────────── Integration delivery worker ──────────────────────────
// Always on (independent of MONITORING_ENABLED): drains the integration queue
// that the API (test sends) and the monitoring pipeline (incident events) fill.
const integrationDeliveryPrisma = createPrisma({ databaseUrl: env.DATABASE_URL });
const integrationConnection = createQueueConnection(env.REDIS_URL);
const integrationWorker = new Worker<IntegrationJobData>(
  INTEGRATION_QUEUE_NAME,
  createIntegrationProcessor({ prisma: integrationDeliveryPrisma, logger }),
  { connection: integrationConnection, concurrency: env.WORKER_CONCURRENCY, stalledInterval: 30_000, maxStalledCount: 2 },
);
integrationWorker.on("ready", () => logger.info({ queue: INTEGRATION_QUEUE_NAME }, "integration worker ready"));
integrationWorker.on("failed", (job, err) =>
  logger.error(
    { jobId: job?.id, deliveryId: job?.data.deliveryId, attempts: job?.attemptsMade, err: err.message },
    "integration job failed",
  ),
);
integrationWorker.on("error", (err) => logger.error({ err }, "integration worker error"));
closers.push(async () => {
  await integrationWorker.close();
  await integrationConnection.quit().catch(() => integrationConnection.disconnect());
  await integrationDeliveryPrisma.$disconnect();
});

// ─────────────────────────── Monitoring engine ──────────────────────────────
if (env.MONITORING_ENABLED) {
  const known = new Set<string>(PROBE_REGIONS);
  const regions = env.PROBE_REGIONS.split(",")
    .map((r) => r.trim())
    .filter((r) => known.has(r)) as ProbeRegion[];
  if (regions.length === 0) regions.push("NA_EAST");

  const prisma = createPrisma({ databaseUrl: env.DATABASE_URL });
  closers.push(() => prisma.$disconnect());

  // Producer/scheduler connection shared across the region queues.
  const queueConnection = createMonitorConnection(env.REDIS_URL);
  const checkQueues = createCheckQueues(queueConnection, regions);

  const scheduler = createScheduler({
    prisma,
    queues: checkQueues as Map<ProbeRegion, SchedulableQueue>,
    logger,
    defaultRegion: regions[0],
    syncIntervalMs: env.SCHEDULER_SYNC_INTERVAL_MS,
  });
  const { stop: stopScheduler } = scheduler.start();
  closers.push(async () => {
    stopScheduler();
    await Promise.all([...checkQueues.values()].map((q) => q.close()));
    await queueConnection.quit().catch(() => queueConnection.disconnect());
  });

  // Alerting: a dispatcher (producer) the pipeline calls on incident flips, and
  // a worker that performs the actual sends queue-first (ADR-003).
  const alertConnection = createMonitorConnection(env.REDIS_URL);
  const alertQueue = createAlertQueue(alertConnection);
  const alerts = createAlertDispatcher({ prisma, queue: alertQueue, logger });
  closers.push(async () => {
    await alertQueue.close();
    await alertConnection.quit().catch(() => alertConnection.disconnect());
  });

  // Integrations: fan incident open/resolve out to Slack/Discord/webhooks. The
  // delivery worker that drains this queue is started unconditionally above.
  const integrationDispatchQueue = createIntegrationQueue(queueConnection);
  const integrations = createIntegrationDispatcher({
    prisma,
    queue: integrationDispatchQueue,
    webUrl: env.WEB_URL,
    logger,
  });
  closers.push(() => integrationDispatchQueue.close());

  const alertWorkerConnection = createMonitorConnection(env.REDIS_URL);
  const alertWorker = new Worker<AlertJobData>(
    ALERT_QUEUE_NAME,
    createAlertProcessor({
      prisma,
      // Only channel types listed here can deliver. Anything else fails the
      // delivery with a real error rather than reporting a phantom success —
      // see createAlertProcessor for why there is no catch-all fallback.
      transports: {
        WEBHOOK: webhookAlertTransport({ prisma, webUrl: env.WEB_URL }),
        EMAIL: emailAlertTransport(sender, env.WEB_URL),
        SLACK: slackAlertTransport({ prisma, webUrl: env.WEB_URL }),
        DISCORD: discordAlertTransport({ prisma, webUrl: env.WEB_URL }),
        TELEGRAM: telegramAlertTransport({ prisma, webUrl: env.WEB_URL }),
        MICROSOFT_TEAMS: msTeamsAlertTransport({ prisma, webUrl: env.WEB_URL }),
      },
      logger,
    }),
    { connection: alertWorkerConnection, concurrency: env.MONITOR_CONCURRENCY, stalledInterval: 30_000, maxStalledCount: 2 },
  );
  alertWorker.on("ready", () => logger.info({ queue: ALERT_QUEUE_NAME }, "alert worker ready"));
  alertWorker.on("failed", (job, err) =>
    logger.error({ jobId: job?.id, deliveryId: job?.data.deliveryId, err: err.message }, "alert job failed"),
  );
  alertWorker.on("error", (err) => logger.error({ err }, "alert worker error"));
  closers.push(async () => {
    await alertWorker.close();
    await alertWorkerConnection.quit().catch(() => alertWorkerConnection.disconnect());
  });

  // Escalation: a starter (producer) the pipeline calls when an incident opens
  // for a monitor with a policy, and a worker that fires the timed steps.
  const escalationConnection = createMonitorConnection(env.REDIS_URL);
  const escalationQueue = createEscalationQueue(escalationConnection);
  const escalation = createEscalationStarter({ prisma, queue: escalationQueue, logger });
  closers.push(async () => {
    await escalationQueue.close();
    await escalationConnection.quit().catch(() => escalationConnection.disconnect());
  });

  // Escalation pages USER/SCHEDULE responders by email. Producer-side queue on
  // the shared connection; the email Worker above drains it with the real
  // SMTP/SES sender, so a page is a genuine send, not a log line.
  const responderEmailQueue = createEmailQueue(queueConnection);
  const responders = emailResponderNotifier({ queue: responderEmailQueue, webUrl: env.WEB_URL });
  closers.push(() => responderEmailQueue.close());

  const escalationWorkerConnection = createMonitorConnection(env.REDIS_URL);
  const escalationWorker = new Worker<EscalationJobData>(
    ESCALATION_QUEUE_NAME,
    createEscalationProcessor({ prisma, queue: escalationQueue, alerts, responders, logger }),
    { connection: escalationWorkerConnection, concurrency: env.MONITOR_CONCURRENCY, stalledInterval: 30_000, maxStalledCount: 2 },
  );
  escalationWorker.on("ready", () => logger.info({ queue: ESCALATION_QUEUE_NAME }, "escalation worker ready"));
  escalationWorker.on("failed", (job, err) =>
    logger.error({ jobId: job?.id, incidentId: job?.data.incidentId, err: err.message }, "escalation job failed"),
  );
  escalationWorker.on("error", (err) => logger.error({ err }, "escalation worker error"));
  closers.push(async () => {
    await escalationWorker.close();
    await escalationWorkerConnection.quit().catch(() => escalationWorkerConnection.disconnect());
  });

  // Daily-stat rollup: folds check_results into monitor_daily_stats, which is
  // what the analytics and status-page uptime views read. Queue-driven so that
  // N replicas still produce one tick (BullMQ dedupes schedulers by id) rather
  // than each running its own timer over the same window.
  if (env.ROLLUP_ENABLED) {
    const rollupConnection = createMonitorConnection(env.REDIS_URL);
    const rollupQueue = createRollupQueue(rollupConnection);
    // The Worker needs its own blocking-capable connection, separate from the
    // queue's — same split the alert and escalation workers use.
    const rollupWorkerConnection = createMonitorConnection(env.REDIS_URL);
    const rollupWorker = new Worker<RollupJobData>(
      ROLLUP_QUEUE_NAME,
      createRollupProcessor({ prisma, logger }),
      // Serial: overlapping ticks would recompute the same window.
      { connection: rollupWorkerConnection, concurrency: 1, stalledInterval: 30_000, maxStalledCount: 2 },
    );
    rollupWorker.on("ready", () => logger.info({ queue: ROLLUP_QUEUE_NAME }, "rollup worker ready"));
    rollupWorker.on("failed", (job, err) =>
      logger.error({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "rollup job failed"),
    );
    rollupWorker.on("error", (err) => logger.error({ err }, "rollup worker error"));

    const rollupScheduler = createRollupScheduler({
      queue: rollupQueue,
      intervalMs: env.ROLLUP_INTERVAL_MS,
      lookbackDays: env.ROLLUP_LOOKBACK_DAYS,
      logger,
    });
    void rollupScheduler.ensure().catch((err) => logger.error({ err }, "rollup scheduler registration failed"));

    closers.push(async () => {
      await rollupWorker.close();
      await rollupQueue.close();
      await rollupWorkerConnection.quit().catch(() => rollupWorkerConnection.disconnect());
      await rollupConnection.quit().catch(() => rollupConnection.disconnect());
    });
  }

  // Automatic public notices for status pages that opted in. Subscriber email
  // goes through the same queue and templates as a manually published notice.
  const statusNoticeEmailQueue = createEmailQueue(queueConnection);
  closers.push(() => statusNoticeEmailQueue.close());
  const statusNoticeNotifier = createStatusNoticeEmailNotifier({
    prisma,
    emailQueue: statusNoticeEmailQueue,
    webUrl: env.WEB_URL,
    logger,
  });
  const statusNotices = createStatusNoticePublisher({ prisma, notifier: statusNoticeNotifier, logger });

  // The recovery resolves its notices best-effort, and a retried or later
  // check reloads a monitor that is already up, so it never resolves them
  // again. A periodic reconciliation pass completes what it missed, exactly
  // once (same claim, index and email job ids). Queue-driven like the rollup,
  // so N replicas still run one pass per tick.
  const reconciler = createStatusNoticeReconciler({ prisma, notifier: statusNoticeNotifier, logger });
  const reconcileQueue = createStatusNoticeReconcileQueue(queueConnection);
  const reconcileWorkerConnection = createMonitorConnection(env.REDIS_URL);
  const reconcileWorker = new Worker<StatusNoticeReconcileJobData>(
    STATUS_NOTICE_RECONCILE_QUEUE_NAME,
    createStatusNoticeReconcileProcessor({ reconciler, logger }),
    // Serial: one pass at a time.
    { connection: reconcileWorkerConnection, concurrency: 1, stalledInterval: 30_000, maxStalledCount: 2 },
  );
  reconcileWorker.on("ready", () =>
    logger.info({ queue: STATUS_NOTICE_RECONCILE_QUEUE_NAME }, "status notice reconcile worker ready"),
  );
  reconcileWorker.on("failed", (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, "status notice reconcile job failed"),
  );
  reconcileWorker.on("error", (err) => logger.error({ err }, "status notice reconcile worker error"));
  void createStatusNoticeReconcileScheduler({ queue: reconcileQueue, logger })
    .ensure()
    .catch((err) => logger.error({ err }, "status notice reconcile scheduler registration failed"));
  closers.push(async () => {
    await reconcileWorker.close();
    await reconcileQueue.close();
    await reconcileWorkerConnection.quit().catch(() => reconcileWorkerConnection.disconnect());
  });

  const processCheck = createCheckProcessor({ prisma, alerts, integrations, escalation, statusNotices, logger });
  for (const region of regions) {
    // Each Worker needs its own blocking-capable connection.
    const connection = createMonitorConnection(env.REDIS_URL);
    const worker = new Worker<CheckJobData>(checkQueueName(region), processCheck, {
      connection,
      concurrency: env.MONITOR_CONCURRENCY,
      stalledInterval: 30_000,
      maxStalledCount: 2,
    });
    worker.on("ready", () => logger.info({ region }, "monitor worker ready"));
    worker.on("failed", (job, err) =>
      logger.error(
        { jobId: job?.id, monitorId: job?.data.monitorId, region, err: err.message },
        "check job failed",
      ),
    );
    worker.on("error", (err) => logger.error({ region, err }, "monitor worker error"));
    closers.push(async () => {
      await worker.close();
      await connection.quit().catch(() => connection.disconnect());
    });
  }

  logger.info({ regions, concurrency: env.MONITOR_CONCURRENCY }, "monitoring engine started");
}

// ──────────────────────────── Graceful shutdown ─────────────────────────────
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down worker");

  const force = setTimeout(() => {
    logger.error("graceful shutdown timed out — forcing exit");
    process.exit(1);
  }, 15_000);
  force.unref();

  // close() waits for in-flight jobs before resolving.
  await Promise.allSettled(closers.map((close) => close()));
  logger.info("worker stopped");
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "unhandled promise rejection");
});

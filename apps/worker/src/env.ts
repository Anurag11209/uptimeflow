import { z } from "zod";

/**
 * An optional setting that `.env.example` ships blank (`KEY=`): read the empty
 * string `--env-file` produces as unset, so the default applies or the setting
 * stays off. Required settings are not wrapped.
 */
function blankAsUnset<T extends z.ZodTypeAny>(inner: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    inner,
  );
}

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    REDIS_URL: z.string().url().default("redis://localhost:6379"),
    DATABASE_URL: z
      .string()
      .url()
      .default("postgresql://uptime:uptime@localhost:5432/backend_uptime?schema=public"),
    /** Public web app URL — used to build links in alert/incident emails. */
    WEB_URL: z.string().url().default("http://localhost:3000"),

    EMAIL_PROVIDER: z.enum(["smtp", "resend", "ses"]).default("smtp"),
    EMAIL_FROM: z.string().default("Backend Uptime <noreply@backenduptime.local>"),
    RESEND_API_KEY: blankAsUnset(z.string().optional()),
    SMTP_URL: z.string().default("smtp://localhost:1025"),

    // Amazon SES (used when EMAIL_PROVIDER=ses). Credentials are optional — the
    // AWS default credential chain (IAM role) applies when omitted.
    AWS_REGION: z.string().default("us-east-1"),
    AWS_ACCESS_KEY_ID: blankAsUnset(z.string().optional()),
    AWS_SECRET_ACCESS_KEY: blankAsUnset(z.string().optional()),
    EMAIL_MAX_RETRIES: z.coerce.number().int().min(1).max(10).default(3),

    /** Parallel email jobs per worker process. */
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),

    // ── Monitoring engine ──────────────────────────────────────────────
    MONITORING_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    /** Comma-separated probe regions this worker serves (e.g. "NA_EAST,EU_WEST"). */
    PROBE_REGIONS: z.string().default("NA_EAST"),
    /** Parallel monitor checks per region worker. */
    MONITOR_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(20),
    /** How often the scheduler reconciles repeatable checks from the DB (ms). */
    SCHEDULER_SYNC_INTERVAL_MS: z.coerce.number().int().min(5_000).default(30_000),

    // ── Daily-stat rollup ──────────────────────────────────────────────
    /** Kill switch for the rollup tick, independent of the probe engine. */
    ROLLUP_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    /** How often the rollup recomputes recent days (ms). */
    ROLLUP_INTERVAL_MS: z.coerce.number().int().min(60_000).default(900_000),
    /**
     * Days before today recomputed on each tick. Recomputing rather than only
     * closing yesterday absorbs late checks and worker downtime; the upsert is
     * idempotent, so the extra work is one query.
     */
    ROLLUP_LOOKBACK_DAYS: z.coerce.number().int().min(0).max(30).default(2),

    OTEL_SERVICE_NAME: blankAsUnset(z.string().default("backend-uptime-worker")),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  })
  .superRefine((env, ctx) => {
    if (env.EMAIL_PROVIDER === "resend" && !env.RESEND_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["RESEND_API_KEY"],
        message: "Required when EMAIL_PROVIDER=resend.",
      });
    }
  });

export type WorkerEnv = z.infer<typeof schema>;

export function parseEnv(source: NodeJS.ProcessEnv): WorkerEnv {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    // eslint-disable-next-line no-console
    console.error(`Invalid worker environment:\n${issues}`);
    process.exit(1);
  }
  return result.data;
}

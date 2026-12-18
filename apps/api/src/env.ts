import { z } from "zod";

const booleanString = z.enum(["true", "false"]).transform((value) => value === "true");

/**
 * Terraform seeds every externally managed secret with the literal `CHANGE_ME`
 * so the ECS task definition can reference the secret before an operator has
 * stored the real value (infra/terraform/modules/secrets/main.tf). It is a
 * marker, not a credential — and reading it as one is dangerous: a Stripe
 * webhook "signed" with a known string verifies, so anyone could forge billing
 * events.
 */
export function isPlaceholderSecret(value: string): boolean {
  return /^change[-_ ]?me$/i.test(value.trim());
}

/** Variables an operator populates out-of-band; a placeholder means "not set". */
export const EXTERNAL_SECRET_KEYS = [
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;

/**
 * An optional externally managed secret. Empty and still-placeholder values
 * are read as absent, so the feature the secret configures stays off instead
 * of running on a value everyone knows.
 */
const externalSecret = z.preprocess(
  (value) =>
    typeof value === "string" && (value.trim() === "" || isPlaceholderSecret(value))
      ? undefined
      : value,
  z.string().min(1).optional(),
);

/**
 * An optional setting that `.env.example` ships blank (`KEY=`). dotenv and
 * `--env-file` turn that into an empty string, which zod's `.optional()` still
 * validates, so `KEY=` is read as unset: the default applies, or the setting
 * stays off. Required settings are not wrapped — blank is still an error there,
 * and so is a blank METRICS_TOKEN in production (see superRefine).
 */
function blankAsUnset<T extends z.ZodTypeAny>(inner: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    inner,
  );
}

/** Stripe signing secrets are `whsec_` followed by a long random string. */
const STRIPE_WEBHOOK_SECRET_SHAPE = /^whsec_\S{16,}$/;

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),

    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url().default("redis://localhost:6379"),

    BETTER_AUTH_SECRET: z.string().min(32, "Must be at least 32 characters. Generate with: openssl rand -base64 32"),
    /** Public URL of this API service (Better Auth base URL). */
    BETTER_AUTH_URL: z.string().url().default("http://localhost:4000"),
    /** Public URL of the web app — trusted origin + email link target. */
    WEB_URL: z.string().url().default("http://localhost:3000"),
    /** Extra comma-separated origins allowed for CORS (previews, custom domains). */
    CORS_ORIGINS: blankAsUnset(z.string().optional()),

    /** Bearer token protecting GET /metrics in production. */
    METRICS_TOKEN: blankAsUnset(z.string().min(16).optional()),

    GITHUB_CLIENT_ID: externalSecret,
    GITHUB_CLIENT_SECRET: externalSecret,
    GOOGLE_CLIENT_ID: externalSecret,
    GOOGLE_CLIENT_SECRET: externalSecret,

    EMAIL_PROVIDER: z.enum(["smtp", "resend", "ses"]).default("smtp"),
    EMAIL_FROM: z.string().default("Backend Uptime <noreply@backenduptime.local>"),
    RESEND_API_KEY: blankAsUnset(z.string().optional()),
    SMTP_URL: z.string().default("smtp://localhost:1025"),

    // Amazon SES (used when EMAIL_PROVIDER=ses); credentials optional (IAM role).
    AWS_REGION: z.string().default("us-east-1"),
    AWS_ACCESS_KEY_ID: blankAsUnset(z.string().optional()),
    AWS_SECRET_ACCESS_KEY: blankAsUnset(z.string().optional()),
    EMAIL_MAX_RETRIES: z.coerce.number().int().min(1).max(10).default(3),

    // Stripe billing. Optional so the app boots without billing configured
    // (local dev, CI, self-hosters who don't charge). When the secret key is
    // present the webhook secret must be too — see superRefine below.
    STRIPE_SECRET_KEY: externalSecret,
    STRIPE_PUBLISHABLE_KEY: externalSecret,
    STRIPE_WEBHOOK_SECRET: externalSecret,

    // Custom domains (Phase 11): the edge hostname customers CNAME their
    // status-page domain to. SSL is issued at that edge (Caddy on-demand TLS).
    CUSTOM_DOMAIN_CNAME_TARGET: z.string().min(1).default("cname.uptimeflow.app"),

    RATE_LIMIT_POINTS: z.coerce.number().int().min(1).default(120),
    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),

    // Public status reads (GET /status/:slug, /incidents, /history) are served
    // from a strict per-process cache for this long, so a page under heavy
    // traffic costs one query per TTL per API process. It is also the most a
    // public read can lag the database. 0 turns the cache off.
    STATUS_PAGE_CACHE_TTL_MS: blankAsUnset(z.coerce.number().int().min(0).max(60_000).default(2_000)),

    // How many reverse proxies between the internet and this process append
    // the address they saw to X-Forwarded-For: 1 behind the load balancer, 2
    // with a CDN in front of it, 0 when clients connect directly. The client
    // address is read that many hops back and nothing further left is
    // believed — rate limits and audit logs are keyed on it. Too high and a
    // client can choose its own address; too low and every client shares the
    // proxy's. Unset: 1 in production, 0 otherwise.
    // Blank is unset, not 0: z.coerce.number() reads "" as 0, which would drop
    // the production default of one hop.
    TRUSTED_PROXY_HOPS: blankAsUnset(z.coerce.number().int().min(0).max(8).optional()),

    ENABLE_OPENAPI_REFERENCE: booleanString.optional(),

    OTEL_EXPORTER_OTLP_ENDPOINT: blankAsUnset(z.string().url().optional()),
    OTEL_SERVICE_NAME: blankAsUnset(z.string().default("backend-uptime-api")),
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
    for (const provider of ["GITHUB", "GOOGLE"] as const) {
      const id = env[`${provider}_CLIENT_ID`];
      const secret = env[`${provider}_CLIENT_SECRET`];
      if (Boolean(id) !== Boolean(secret)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [`${provider}_CLIENT_SECRET`],
          message: `${provider}_CLIENT_ID and ${provider}_CLIENT_SECRET must be set together.`,
        });
      }
    }
    if (env.NODE_ENV === "production" && !env.METRICS_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["METRICS_TOKEN"],
        message: "Required in production — /metrics must not be public.",
      });
    }
    // Webhook signature verification is impossible without the signing secret,
    // so a configured Stripe integration must supply both.
    if (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STRIPE_WEBHOOK_SECRET"],
        message: "Required when STRIPE_SECRET_KEY is set — webhooks can't be verified without it.",
      });
    }
    // The webhook secret is the only credential on an unauthenticated route.
    // Refuse anything that is not shaped like a Stripe signing secret rather
    // than verify events against a guessable value.
    if (env.STRIPE_WEBHOOK_SECRET && !STRIPE_WEBHOOK_SECRET_SHAPE.test(env.STRIPE_WEBHOOK_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STRIPE_WEBHOOK_SECRET"],
        message:
          "Must be a Stripe webhook signing secret (whsec_…). Copy it from the Stripe dashboard endpoint or `stripe listen`.",
      });
    }
  });

export type Env = z.infer<typeof schema> & {
  corsOrigins: string[];
  isProduction: boolean;
  enableOpenApiReference: boolean;
  /** True when Stripe billing is fully configured (secret + webhook secret). */
  billingEnabled: boolean;
  /**
   * Names of external secrets that still hold the `CHANGE_ME` placeholder and
   * were therefore ignored. Logged at startup so an operator can see why a
   * feature is off.
   */
  ignoredPlaceholderSecrets: string[];
  /** Resolved TRUSTED_PROXY_HOPS — Express's `trust proxy` hop count. */
  trustedProxyHops: number;
};

/** TRUSTED_PROXY_HOPS when set; otherwise one hop (the load balancer) in production. */
export function resolveTrustedProxyHops(
  env: Pick<z.infer<typeof schema>, "TRUSTED_PROXY_HOPS" | "NODE_ENV">,
): number {
  return env.TRUSTED_PROXY_HOPS ?? (env.NODE_ENV === "production" ? 1 : 0);
}

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    // eslint-disable-next-line no-console
    console.error(`Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  const env = result.data;
  const extraOrigins = env.CORS_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  return {
    ...env,
    corsOrigins: [...new Set([env.WEB_URL, ...extraOrigins])],
    isProduction: env.NODE_ENV === "production",
    enableOpenApiReference: env.ENABLE_OPENAPI_REFERENCE ?? env.NODE_ENV !== "production",
    billingEnabled: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
    ignoredPlaceholderSecrets: EXTERNAL_SECRET_KEYS.filter((key) => {
      const raw = source[key];
      return typeof raw === "string" && isPlaceholderSecret(raw);
    }),
    trustedProxyHops: resolveTrustedProxyHops(env),
  };
}

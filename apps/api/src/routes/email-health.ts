import { Router } from "express";
import type { EmailProvider } from "@backend-uptime/notifications";
import type { Env } from "../env.js";
import { requireOpsToken } from "../middleware/ops-token.js";

export interface EmailHealthDeps {
  emailProvider: EmailProvider;
  env: Pick<Env, "METRICS_TOKEN">;
}

/**
 * GET /internal/email/health — checks the email provider (SES) is reachable and
 * sending-enabled; returns 200 when healthy, 503 otherwise.
 *
 * Operator-only: it requires the operations bearer token (`METRICS_TOKEN`),
 * like `/metrics`. Unlike `/healthz` it is not free to answer — every call
 * makes a provider API request (SES `GetAccount`) — and on failure it reports
 * the provider's own error text, which can name the AWS account and role.
 * The check runs only after the token has been accepted.
 */
export function emailHealthRouter(deps: EmailHealthDeps): Router {
  const router = Router();

  router.get("/internal/email/health", requireOpsToken(deps.env), async (_req, res) => {
    const health = await deps.emailProvider.healthCheck();
    res.status(health.status === "healthy" ? 200 : 503).json({
      provider: health.provider,
      status: health.status,
      region: health.region ?? null,
      ...(health.detail ? { detail: health.detail } : {}),
    });
  });

  return router;
}

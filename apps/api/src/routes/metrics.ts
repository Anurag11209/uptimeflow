import { Router } from "express";
import type { Registry } from "prom-client";
import type { Env } from "../env.js";
import { requireOpsToken } from "../middleware/ops-token.js";

/**
 * Prometheus scrape endpoint. In production a bearer token is required
 * (env enforces METRICS_TOKEN is set); locally it is open for convenience.
 */
export function metricsRouter(deps: {
  registry: Registry;
  env: Pick<Env, "METRICS_TOKEN" | "isProduction">;
}): Router {
  const router = Router();

  router.get("/metrics", requireOpsToken(deps.env), async (_req, res) => {
    res.setHeader("Content-Type", deps.registry.contentType);
    res.send(await deps.registry.metrics());
  });

  return router;
}

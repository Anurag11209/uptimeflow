import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import type { Env } from "../env.js";

const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/**
 * Compares two secrets without revealing, through how long it takes, how much
 * of a guess was right. Both sides are hashed first so that inputs of
 * different lengths are compared in the same time too.
 */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Guards the operational endpoints (`/metrics`, `/internal/*`).
 *
 * These are for operators and scrapers, but the load balancer forwards them
 * like any other path, so "internal" in the URL protects nothing: whoever can
 * reach the API can call them. They therefore require
 * `Authorization: Bearer <METRICS_TOKEN>`.
 *
 * The token is mandatory in production (the API refuses to start without it).
 * With no token configured — local development — the endpoints are open.
 */
export function requireOpsToken(env: Pick<Env, "METRICS_TOKEN">): RequestHandler {
  return (req, res, next) => {
    const token = env.METRICS_TOKEN;
    if (!token) {
      next();
      return;
    }
    const header = req.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!presented || !safeEqual(presented, token)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res
        .status(401)
        .json({ error: { code: "unauthorized", message: "A valid operations token is required." } });
      return;
    }
    next();
  };
}

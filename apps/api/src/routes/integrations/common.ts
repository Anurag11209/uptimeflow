import { z } from "zod";
import type { Request } from "express";
import type { IntegrationActor } from "../../services/integration.service.js";
import type { Prisma, PrismaClient } from "@backend-uptime/db";
import { invalidateChannelsForIntegration } from "@backend-uptime/monitoring";
import type {
  IntegrationDelegate,
  IntegrationTransactionRunner,
} from "../../services/integration.service.js";

export const nameSchema = z.string().trim().min(1).max(120);

/** Mask a secret URL/token for read responses — only a short suffix is shown. */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return "••••";
  return `••••${value.slice(-6)}`;
}

export function actorOf(req: Request): IntegrationActor {
  const principal = req.orgContext!.principal;
  return {
    userId: principal.type === "session" ? principal.userId : null,
    actorType: principal.type === "session" ? "user" : "api_key",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

/**
 * Runs an integration's destination-moving write and the invalidation of its
 * referencing channels inside one PostgreSQL transaction.
 *
 * `pickDelegate` selects the provider's model off the transaction client, and
 * the invalidation is handed that SAME client — not the ambient one — so both
 * writes share a single commit. Passing the ambient client here would type-
 * check perfectly and silently restore the split-commit window, which is why
 * the scope hands the caller a pre-bound `invalidate` rather than letting each
 * provider assemble one.
 *
 * Shared so all five providers get identical semantics from one line each.
 */
export function transactionalDestinationWrites(
  prisma: PrismaClient,
  pickDelegate: (tx: Prisma.TransactionClient) => IntegrationDelegate,
): IntegrationTransactionRunner {
  return (fn) =>
    prisma.$transaction((tx) =>
      fn({
        delegate: pickDelegate(tx),
        invalidate: (organizationId, integrationId) =>
          invalidateChannelsForIntegration(tx, organizationId, integrationId),
      }),
    );
}

import { z } from "zod";
import type { Request } from "express";
import type { IntegrationActor } from "../../services/integration.service.js";
import type { PrismaClient } from "@backend-uptime/db";
import { invalidateChannelsForIntegration } from "@backend-uptime/monitoring";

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
 * Hook that clears verification on every alert channel referencing this
 * integration, because the integration's endpoint is those channels' actual
 * destination. Shared so all five providers invalidate identically.
 */
export function destinationInvalidator(prisma: PrismaClient) {
  return async (organizationId: string, integrationId: string): Promise<void> => {
    await invalidateChannelsForIntegration(prisma, organizationId, integrationId);
  };
}

import { Router, type Request } from "express";
import { z } from "zod";
import { AppError, paginationQuerySchema } from "@backend-uptime/shared";
import type { PrismaClient } from "@backend-uptime/db";
import { orgContext } from "../middleware/org-context.js";
import { requirePermission } from "../middleware/require-permission.js";
import { getValidated, validate } from "../middleware/validate.js";
import type {
  AlertChannelActor,
  AlertChannelListQuery,
  AlertChannelService,
  CreateAlertChannelInput,
  UpdateAlertChannelInput,
} from "../services/alert-channel.service.js";

const SUPPORTED_CHANNEL_TYPES = [
  "EMAIL",
  "SMS",
  "VOICE",
  "SLACK",
  "DISCORD",
  "TELEGRAM",
  "MICROSOFT_TEAMS",
  "WEBHOOK",
  "PAGERDUTY",
  "OPSGENIE",
] as const;

const createChannelSchema = z.object({
  type: z.enum(SUPPORTED_CHANNEL_TYPES),
  name: z.string().trim().min(1).max(200),
  config: z.record(z.unknown()),
});

const updateChannelSchema = createChannelSchema.partial();

const listQuerySchema = paginationQuerySchema.extend({
  type: z.enum(SUPPORTED_CHANNEL_TYPES).optional(),
});

function actorOf(req: Request): AlertChannelActor {
  const principal = req.orgContext!.principal;
  return {
    userId: principal.type === "session" ? principal.userId : null,
    actorType: principal.type === "session" ? "user" : "api_key",
  };
}

function channelIdOf(req: Request): string {
  const id = req.params.channelId;
  if (typeof id !== "string" || id.length === 0)
    throw AppError.notFound("Alert channel not found.");
  return id;
}

export interface AlertChannelsRouterDeps {
  prisma: PrismaClient;
  channels: AlertChannelService;
}

export function alertChannelsRouter(deps: AlertChannelsRouterDeps): Router {
  const router = Router({ mergeParams: true });

  router.use(orgContext(deps.prisma));

  // ── List ────────────────────────────────────────────────────────────────────
  router.get(
    "/",
    requirePermission("alertChannel", "read"),
    validate({ query: listQuerySchema }),
    async (req, res, next) => {
      try {
        const query = getValidated<AlertChannelListQuery>(req, "query");
        const page = await deps.channels.list(req.orgContext!.organizationId, query);
        res.json(page);
      } catch (err) {
        next(err);
      }
    },
  );

  // ── Create ──────────────────────────────────────────────────────────────────
  router.post(
    "/",
    requirePermission("alertChannel", "create"),
    validate({ body: createChannelSchema }),
    async (req, res, next) => {
      try {
        const input = getValidated<CreateAlertChannelInput>(req, "body");
        const channel = await deps.channels.create(
          req.orgContext!.organizationId,
          input,
          actorOf(req),
        );
        res.status(201).json(channel);
      } catch (err) {
        next(err);
      }
    },
  );

  // ── Get ─────────────────────────────────────────────────────────────────────
  router.get("/:channelId", requirePermission("alertChannel", "read"), async (req, res, next) => {
    try {
      const detail = await deps.channels.get(req.orgContext!.organizationId, channelIdOf(req));
      if (!detail) throw AppError.notFound("Alert channel not found.");
      res.json(detail);
    } catch (err) {
      next(err);
    }
  });

  // ── Update ──────────────────────────────────────────────────────────────────
  router.patch(
    "/:channelId",
    requirePermission("alertChannel", "update"),
    validate({ body: updateChannelSchema }),
    async (req, res, next) => {
      try {
        const input = getValidated<UpdateAlertChannelInput>(req, "body");
        const detail = await deps.channels.update(
          req.orgContext!.organizationId,
          channelIdOf(req),
          input,
          actorOf(req),
        );
        if (!detail) throw AppError.notFound("Alert channel not found.");
        res.json(detail);
      } catch (err) {
        next(err);
      }
    },
  );

  // ── Enable / Disable ────────────────────────────────────────────────────────
  router.post(
    "/:channelId/enable",
    requirePermission("alertChannel", "update"),
    async (req, res, next) => {
      try {
        const detail = await deps.channels.enable(
          req.orgContext!.organizationId,
          channelIdOf(req),
          actorOf(req),
        );
        if (!detail) throw AppError.notFound("Alert channel not found.");
        res.json(detail);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    "/:channelId/disable",
    requirePermission("alertChannel", "update"),
    async (req, res, next) => {
      try {
        const detail = await deps.channels.disable(
          req.orgContext!.organizationId,
          channelIdOf(req),
          actorOf(req),
        );
        if (!detail) throw AppError.notFound("Alert channel not found.");
        res.json(detail);
      } catch (err) {
        next(err);
      }
    },
  );

  // ── Test send ───────────────────────────────────────────────────────────────
  // Sends a real notification and answers with the result, rather than
  // enqueueing — see AlertChannelService.test for why this one is synchronous.
  // Uses the "update" permission, matching the integrations test button.
  router.post("/:channelId/test", requirePermission("alertChannel", "update"), async (req, res, next) => {
    try {
      const result = await deps.channels.test(
        req.orgContext!.organizationId,
        channelIdOf(req),
        actorOf(req),
      );
      if (!result) throw AppError.notFound("Alert channel not found.");
      // 202 for a queued send: the provider has not answered yet, and the
      // client must poll the status route below. 200 only when the provider
      // already accepted it synchronously.
      res.status(result.outcome === "queued" ? 202 : 200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Poll the outcome of a queued test send. Read-only, so it takes the "read"
  // permission even though queueing the test takes "update" — a viewer who is
  // handed the link should be able to see whether alerting works.
  router.get(
    "/:channelId/test/:deliveryId",
    requirePermission("alertChannel", "read"),
    async (req, res, next) => {
      try {
        const deliveryId = req.params.deliveryId;
        if (typeof deliveryId !== "string" || deliveryId.length === 0) {
          throw AppError.notFound("Test send not found.");
        }
        const status = await deps.channels.getTestStatus(
          req.orgContext!.organizationId,
          deliveryId,
        );
        if (!status) throw AppError.notFound("Test send not found.");
        res.json(status);
      } catch (err) {
        next(err);
      }
    },
  );

  // ── Delete ──────────────────────────────────────────────────────────────────
  router.delete(
    "/:channelId",
    requirePermission("alertChannel", "delete"),
    async (req, res, next) => {
      try {
        const deleted = await deps.channels.remove(
          req.orgContext!.organizationId,
          channelIdOf(req),
          actorOf(req),
        );
        if (!deleted) throw AppError.notFound("Alert channel not found.");
        res.json({ success: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

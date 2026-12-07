import type { IntegrationType, PrismaClient } from "@backend-uptime/db";
import type { IntegrationEvent, IntegrationEventName } from "@backend-uptime/notifications";
import { INTEGRATION_JOB_NAME, type IntegrationJobData } from "./queue.js";
import { integrationKey, type IntegrationKey } from "../alerting/integration-key.js";

/** Minimal queue surface (real BullMQ Queue satisfies it; tests pass a fake). */
export interface IntegrationEnqueuer {
  add(name: string, data: IntegrationJobData, opts?: { jobId?: string }): Promise<unknown>;
}

export interface IncidentDispatchContext {
  incidentId: string;
  organizationId: string;
  monitorId: string;
  monitorName: string;
  kind: "opened" | "resolved";
  /**
   * Integrations the monitor's alert channels have already delivered this
   * transition to, mapped to the delivery that covers each — the `claims` of
   * the AlertDispatchResult from the channel dispatch that ran just before this
   * one.
   *
   * A subscription that matches one of these is recorded as SUPPRESSED instead
   * of being sent: the endpoint is already being paged for this transition by a
   * route the operator configured, and sending again is what made one outage
   * arrive twice.
   *
   * Omitted (or empty) means no channel covered anything, so every subscription
   * delivers — which is also the behaviour when alert channels are not
   * configured at all.
   */
  claimedIntegrations?: ReadonlyMap<IntegrationKey, string>;
}

export interface EventDispatchContext {
  organizationId: string;
  eventName: IntegrationEventName;
  /** Stable per-event-instance id used to build idempotent dedupe keys. */
  dedupeBase: string;
  event: IntegrationEvent;
}

export interface TestDispatchContext {
  organizationId: string;
  integrationType: IntegrationType;
  integrationId: string;
  event: IntegrationEvent;
}

export interface IntegrationDispatcher {
  /** Fan an incident transition out to every enabled integration for the org. */
  dispatchIncident(ctx: IncidentDispatchContext): Promise<number>;
  /** Fan an arbitrary event out (acks, maintenance, …) to all enabled integrations. */
  dispatchEvent(ctx: EventDispatchContext): Promise<number>;
  /** Enqueue a single delivery to one specific integration (the test button). */
  dispatchTest(ctx: TestDispatchContext): Promise<string>;
}

export interface IntegrationDispatcherDeps {
  prisma: PrismaClient;
  queue: IntegrationEnqueuer;
  /** Public app origin used to build deep links. */
  webUrl: string;
  logger?: { info(o: Record<string, unknown>, m: string): void };
}

interface Target {
  type: IntegrationType;
  id: string;
}

/**
 * Resolves an org's enabled integrations and enqueues one delivery per target,
 * recording a PENDING IntegrationDelivery row first (queue-first, ADR-003).
 * The delivery's dedupeKey makes the whole fan-out idempotent: replaying the
 * same event never creates a second row or a second send.
 */
export function createIntegrationDispatcher(deps: IntegrationDispatcherDeps): IntegrationDispatcher {
  const webUrl = deps.webUrl.replace(/\/$/, "");

  /** Every enabled, non-deleted integration target for the org. */
  async function targetsFor(organizationId: string): Promise<Target[]> {
    const where = { organizationId, enabled: true, deletedAt: null };
    const [slack, discord, webhook, telegram, msTeams] = await Promise.all([
      deps.prisma.slackIntegration.findMany({ where, select: { id: true } }),
      deps.prisma.discordIntegration.findMany({ where, select: { id: true } }),
      deps.prisma.webhookIntegration.findMany({ where, select: { id: true } }),
      deps.prisma.telegramIntegration.findMany({ where, select: { id: true } }),
      deps.prisma.msTeamsIntegration.findMany({ where, select: { id: true } }),
    ]);
    return [
      ...slack.map((s) => ({ type: "SLACK" as const, id: s.id })),
      ...discord.map((d) => ({ type: "DISCORD" as const, id: d.id })),
      ...webhook.map((w) => ({ type: "WEBHOOK" as const, id: w.id })),
      ...telegram.map((t) => ({ type: "TELEGRAM" as const, id: t.id })),
      ...msTeams.map((m) => ({ type: "MICROSOFT_TEAMS" as const, id: m.id })),
    ];
  }

  async function fanOut(
    organizationId: string,
    eventName: string,
    dedupeBase: string,
    event: IntegrationEvent,
    claimed?: ReadonlyMap<IntegrationKey, string>,
  ): Promise<number> {
    const targets = await targetsFor(organizationId);
    let enqueued = 0;
    let suppressed = 0;
    for (const target of targets) {
      const dedupeKey = `${dedupeBase}:${target.type}:${target.id}`;
      // Matched on (type, id), never on endpoint URL: two integrations sharing
      // a URL are separate destinations the operator created separately.
      const supersededBy = claimed?.get(integrationKey(target.type, target.id));
      // Idempotency: a unique dedupeKey means a replay collides and is skipped.
      let deliveryId: string;
      try {
        const delivery = await deps.prisma.integrationDelivery.create({
          data: {
            organizationId,
            integrationType: target.type,
            integrationId: target.id,
            event: eventName,
            // Written either way, so an operator looking at this integration's
            // history can see the subscription matched and why it did not send.
            status: supersededBy ? "SUPPRESSED" : "PENDING",
            supersededByDeliveryId: supersededBy ?? null,
            dedupeKey,
          },
          select: { id: true },
        });
        deliveryId = delivery.id;
      } catch {
        continue; // dedupeKey already exists — already dispatched.
      }
      if (supersededBy) {
        suppressed++;
        continue; // evidence recorded; the alert channel is sending this one
      }
      await deps.queue.add(
        INTEGRATION_JOB_NAME,
        { deliveryId, integrationType: target.type, integrationId: target.id, organizationId, event },
        { jobId: deliveryId },
      );
      enqueued++;
    }
    deps.logger?.info({ organizationId, event: eventName, enqueued, suppressed }, "integrations dispatched");
    return enqueued;
  }

  return {
    dispatchEvent(ctx) {
      return fanOut(ctx.organizationId, ctx.eventName, ctx.dedupeBase, ctx.event);
    },

    async dispatchTest(ctx) {
      const delivery = await deps.prisma.integrationDelivery.create({
        data: {
          organizationId: ctx.organizationId,
          integrationType: ctx.integrationType,
          integrationId: ctx.integrationId,
          event: "test",
          status: "PENDING",
        },
        select: { id: true },
      });
      await deps.queue.add(
        INTEGRATION_JOB_NAME,
        {
          deliveryId: delivery.id,
          integrationType: ctx.integrationType,
          integrationId: ctx.integrationId,
          organizationId: ctx.organizationId,
          event: ctx.event,
        },
        { jobId: delivery.id },
      );
      deps.logger?.info({ deliveryId: delivery.id, integrationType: ctx.integrationType }, "integration test dispatched");
      return delivery.id;
    },

    dispatchIncident(ctx) {
      const opened = ctx.kind === "opened";
      const event: IntegrationEvent = {
        event: opened ? "incident.opened" : "incident.resolved",
        title: opened ? `${ctx.monitorName} is down` : `${ctx.monitorName} has recovered`,
        monitorName: ctx.monitorName,
        status: opened ? "DOWN" : "RESOLVED",
        url: `${webUrl}/dashboard/incidents/${ctx.incidentId}`,
        timestamp: new Date().toISOString(),
      };
      return fanOut(
        ctx.organizationId,
        `incident.${ctx.kind}`,
        `incident:${ctx.incidentId}:${ctx.kind}`,
        event,
        ctx.claimedIntegrations,
      );
    },
  };
}

import type { PrismaClient } from "@backend-uptime/db";
import { ALERT_JOB_NAME, type AlertJobData, type AlertKind } from "./queue.js";
import { channelIntegrationKey, type IntegrationKey } from "./integration-key.js";

export interface AlertContext {
  incidentId: string;
  organizationId: string;
  monitorId: string;
  kind: AlertKind;
}

export interface ChannelDispatchContext {
  incidentId: string;
  organizationId: string;
  channelIds: string[];
  kind: AlertKind;
}

/**
 * What one transition's channel dispatch did.
 *
 * `claims` is the reason this is an object rather than a count. The org-wide
 * integration fan-out runs straight after this (see pipeline.ts) and must not
 * deliver again to an integration a channel has already covered — so it needs
 * to know which integrations were claimed, and by which delivery.
 *
 * Handed over in memory rather than re-derived from the database by the
 * fan-out, for two reasons. It is exact: these are the deliveries that were
 * actually recorded, not the bindings that merely existed a moment ago, so a
 * binding added or removed between the two calls cannot make the fan-out
 * suppress a send that never happened. And NotificationDelivery does not record
 * which transition it belongs to, so a query by incidentId alone could not tell
 * this resolve's rows from this incident's earlier open — and would suppress
 * the recovery notice.
 */
export interface AlertDispatchResult {
  /** Deliveries actually queued. Suppressed duplicates are not counted. */
  enqueued: number;
  /** Integration key → the delivery id that covers it. */
  claims: Map<IntegrationKey, string>;
}

export interface AlertDispatcher {
  /** Resolve a monitor's channels, record deliveries, enqueue sends. */
  dispatch(ctx: AlertContext): Promise<AlertDispatchResult>;
  /** Dispatch to an explicit set of channels (used by escalation steps). */
  dispatchToChannels(ctx: ChannelDispatchContext): Promise<number>;
}

/** Minimal queue surface (real BullMQ Queue satisfies it; tests pass a fake). */
export interface AlertEnqueuer {
  add(name: string, data: AlertJobData, opts?: unknown): Promise<unknown>;
}

export interface AlertDispatcherDeps {
  prisma: PrismaClient;
  queue: AlertEnqueuer;
  logger?: { info(o: Record<string, unknown>, m: string): void };
}

/**
 * Fans an incident event out to every alert channel bound to the monitor. It
 * records one NotificationDelivery (PENDING) per channel and enqueues a send
 * job — queue-first (ADR-003), so the check pipeline never blocks on a provider.
 * Channels are filtered to enabled, non-deleted; all rows carry organizationId.
 */
export function createAlertDispatcher(deps: AlertDispatcherDeps): AlertDispatcher {
  return {
    async dispatch(ctx) {
      const bindings = await deps.prisma.monitorChannel.findMany({
        where: { monitorId: ctx.monitorId, channel: { enabled: true, deletedAt: null } },
        select: { channelId: true, channel: { select: { type: true, config: true } } },
        // Deterministic winner when two channels point at one integration: the
        // same channel wins every transition, so the delivery history for an
        // integration stays on one row rather than alternating between two.
        orderBy: { channelId: "asc" },
      });

      const claims = new Map<IntegrationKey, string>();
      let enqueued = 0;
      let suppressed = 0;

      for (const binding of bindings) {
        const { channelId } = binding;
        // `?.` though the relation is non-nullable: a missing channel here would
        // mean no dedupe for that row, which sends — far better than throwing
        // and cancelling the dispatch for every OTHER channel on the monitor.
        const key = binding.channel
          ? channelIntegrationKey(binding.channel.type, binding.channel.config)
          : null;
        // Two channels on one monitor pointing at the same integration are one
        // destination, however the operator arrived at that configuration.
        const supersededBy = key ? claims.get(key) : undefined;

        const delivery = await deps.prisma.notificationDelivery.create({
          data: {
            organizationId: ctx.organizationId,
            channelId,
            incidentId: ctx.incidentId,
            // Recorded either way. A suppressed duplicate is evidence that this
            // route matched too, which is what lets an operator see why a
            // channel they configured shows no send of its own.
            status: supersededBy ? "SUPPRESSED" : "PENDING",
            supersededByDeliveryId: supersededBy ?? null,
            attempts: 0,
          },
          select: { id: true },
        });

        if (supersededBy) {
          suppressed++;
          continue; // no job: the claiming delivery is sending to this endpoint
        }

        if (key) claims.set(key, delivery.id);
        await deps.queue.add(ALERT_JOB_NAME, {
          deliveryId: delivery.id,
          incidentId: ctx.incidentId,
          channelId,
          organizationId: ctx.organizationId,
          kind: ctx.kind,
        });
        enqueued++;
      }

      deps.logger?.info(
        { incidentId: ctx.incidentId, kind: ctx.kind, enqueued, suppressed },
        "alerts dispatched",
      );
      return { enqueued, claims };
    },

    async dispatchToChannels(ctx) {
      let enqueued = 0;
      for (const channelId of ctx.channelIds) {
        // Verify the channel belongs to the org and is live — never enqueue to a
        // cross-tenant or disabled channel.
        const channel = await deps.prisma.alertChannel.findFirst({
          where: { id: channelId, organizationId: ctx.organizationId, enabled: true, deletedAt: null },
          select: { id: true },
        });
        if (!channel) continue;
        const delivery = await deps.prisma.notificationDelivery.create({
          data: {
            organizationId: ctx.organizationId,
            channelId,
            incidentId: ctx.incidentId,
            status: "PENDING",
            attempts: 0,
          },
          select: { id: true },
        });
        await deps.queue.add(ALERT_JOB_NAME, {
          deliveryId: delivery.id,
          incidentId: ctx.incidentId,
          channelId,
          organizationId: ctx.organizationId,
          kind: ctx.kind,
        });
        enqueued++;
      }
      deps.logger?.info({ incidentId: ctx.incidentId, enqueued }, "channel alerts dispatched");
      return enqueued;
    },
  };
}

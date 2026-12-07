import type { Job } from "bullmq";
import type { AlertChannelType, PrismaClient } from "@backend-uptime/db";
import { redactAndTruncate } from "@backend-uptime/shared";
import { ALERT_TEST_JOB_NAME, type AlertJobData } from "./queue.js";
import { recordChannelVerified } from "./verification.js";
import type { AlertPayload, AlertTransport } from "./transports.js";

export interface AlertProcessorLogger {
  info(payload: Record<string, unknown>, message: string): void;
  error(payload: Record<string, unknown>, message: string): void;
}

export interface AlertProcessorDeps {
  prisma: PrismaClient;
  /**
   * Per-channel-type transports. There is deliberately no fallback: a channel
   * type absent from this map fails the delivery rather than being quietly
   * absorbed. A catch-all that returns success would mark alerts DELIVERED and
   * write a "notification sent" timeline entry for a message nobody received,
   * which is worse than an outright failure — the customer believes they were
   * paged. Adding a channel type means adding a real transport.
   */
  transports?: Partial<Record<AlertChannelType, AlertTransport>>;
  logger?: AlertProcessorLogger;
}

export interface AlertJobResult {
  deliveryId: string;
  skipped?: "no_delivery" | "already_delivered" | "no_transport";
  delivered?: boolean;
  /** True when this was an operator test send rather than a real incident. */
  test?: boolean;
  /**
   * Test sends only: whether the channel was marked verified. False when the
   * configuration changed between the send and the record, so the message
   * cannot vouch for what the row now holds.
   */
  verifiedChannel?: boolean;
}

/**
 * Processes one alert delivery: sends it over the channel's transport and
 * records the result on the NotificationDelivery plus a NOTIFICATION_SENT entry
 * on the incident timeline. Idempotent (skips an already-delivered row);
 * throwing on transport failure hands the retry back to BullMQ.
 */
export function createAlertProcessor(deps: AlertProcessorDeps) {
  const transports = deps.transports ?? {};

  return async (job: Job<AlertJobData>): Promise<AlertJobResult> => {
    const { deliveryId, incidentId } = job.data;
    // Test sends share this processor, queue and transport map with real alerts
    // on purpose — see ALERT_TEST_JOB_NAME. Only the payload source and the
    // timeline write differ.
    const isTest = job.name === ALERT_TEST_JOB_NAME;

    const delivery = await deps.prisma.notificationDelivery.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        status: true,
        // organizationId travels with the channel so a transport that resolves
        // related rows (e.g. SLACK → SlackIntegration) can scope by tenant.
        // `destinationRevision` identifies the destination we are about to test.
        // Carried through so acceptance can only be recorded against that exact
        // revision — see recordChannelVerified.
        channel: {
          select: {
            id: true,
            organizationId: true,
            type: true,
            name: true,
            config: true,
            destinationRevision: true,
          },
        },
        incident: {
          select: {
            id: true,
            title: true,
            summary: true,
            severity: true,
            startedAt: true,
            resolvedAt: true,
            monitor: { select: { name: true } },
          },
        },
      },
    });
    if (!delivery) return { deliveryId, skipped: "no_delivery" };
    // A real alert whose incident vanished is unprocessable. A test send has no
    // incident by design, so the same check would discard every test.
    if (!isTest && !delivery.incident) return { deliveryId, skipped: "no_delivery" };
    if (delivery.status === "DELIVERED" || delivery.status === "SENT") {
      return { deliveryId, skipped: "already_delivered", test: isTest };
    }

    const transport = transports[delivery.channel.type];
    if (!transport) {
      // Fail closed, and loudly. Returning (rather than throwing) is deliberate:
      // a retry can never conjure a transport, so BullMQ backoff would only
      // delay the same outcome. No NOTIFICATION_SENT event is written.
      const lastError = `No transport configured for channel type ${delivery.channel.type} — nothing was sent.`;
      await deps.prisma.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status: "FAILED", lastError },
      });
      deps.logger?.error(
        { deliveryId, incidentId, channelId: delivery.channel.id, channelType: delivery.channel.type },
        "alert not sent — no transport for channel type",
      );
      return { deliveryId, skipped: "no_transport" };
    }

    const now = new Date();
    await deps.prisma.notificationDelivery.update({
      where: { id: delivery.id },
      data: { status: "SENDING", attempts: { increment: 1 }, sentAt: now },
    });

    let payload: AlertPayload;
    if (isTest) {
      payload = {
        // Carried through so the transports can render a test AS a test. This
        // used to say "opened", which is how a test reached receivers under the
        // `incident.opened` event name.
        kind: "test",
        // No incident exists for a test send; the delivery id keeps the message
        // traceable from the inbox or receiver back to the row. Integration
        // channels no longer build a link from it — `toAlertEvent` points a
        // test at the alert-channels page instead.
        incidentId: deliveryId,
        monitorName: delivery.channel.name,
        title: `Test alert from ${delivery.channel.name}`,
        // Drives the subject prefix, so the message reads "[TEST] …" and is
        // never mistaken for a real page.
        severity: "TEST",
        summary: "If you can read this, this channel can page you. No incident was created.",
        occurredAt: now.toISOString(),
      };
    } else {
      const incident = delivery.incident;
      // Unreachable — guarded above. Re-checked so the payload below needs no
      // non-null assertion.
      if (!incident) return { deliveryId, skipped: "no_delivery" };
      payload = {
        kind: job.data.kind,
        incidentId: incident.id,
        monitorName: incident.monitor?.name ?? "monitor",
        title: incident.title,
        severity: incident.severity,
        summary: incident.summary,
        occurredAt: now.toISOString(),
      };
    }

    try {
      const { providerMessageId } = await transport(delivery.channel, payload);

      if (isTest) {
        // SENT, not DELIVERED: the transport resolving means the provider
        // ACCEPTED the message, which is all we can observe synchronously.
        // Actual inbox receipt only becomes knowable via provider feedback
        // (SES events), which nothing consumes yet. Real alerts still write
        // DELIVERED here; unifying them is a follow-up, and the dashboard maps
        // both to "accepted" so the distinction never misleads a customer.
        await deps.prisma.notificationDelivery.update({
          where: { id: delivery.id },
          data: { status: "SENT", providerMessageId },
        });

        // Recorded here, by the worker that actually sent the message — not by
        // whoever happens to poll for the result. Verification must not depend
        // on a dashboard staying open, and a read endpoint must not write.
        const verifiedChannel = await recordChannelVerified(
          deps.prisma,
          {
            channelId: delivery.channel.id,
            organizationId: delivery.channel.organizationId,
            destinationRevision: delivery.channel.destinationRevision,
          },
          new Date(),
        );

        deps.logger?.info(
          { deliveryId, channelType: delivery.channel.type, verifiedChannel },
          verifiedChannel
            ? "test alert accepted by provider"
            : "test alert accepted, but the destination moved during the test — not marked verified",
        );
        return { deliveryId, delivered: true, test: true, verifiedChannel };
      }

      await deps.prisma.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status: "DELIVERED", deliveredAt: new Date(), providerMessageId },
      });
      await deps.prisma.incidentEvent.create({
        data: {
          // A test writes no timeline entry — there is no incident to annotate,
          // and a synthetic one would pollute real incident history.
          incidentId: payload.incidentId,
          type: "NOTIFICATION_SENT",
          message: `Alert (${job.data.kind}) sent via ${delivery.channel.name}.`,
          metadata: { channelId: delivery.channel.id, channelType: delivery.channel.type, deliveryId },
        },
      });
      deps.logger?.info({ deliveryId, channelType: delivery.channel.type }, "alert delivered");
      return { deliveryId, delivered: true };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      // Provider errors routinely echo the credential back (a webhook URL is
      // the credential). This column is rendered in the dashboard, so redact
      // before it is stored, not at display time.
      const message = redactAndTruncate(raw);
      await deps.prisma.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status: "FAILED", lastError: message },
      });
      deps.logger?.error({ deliveryId, err: message, test: isTest }, "alert delivery failed");
      if (isTest) {
        // Do not rethrow: a test is enqueued with attempts=1, so BullMQ would
        // not retry anyway, and failing the job would count an operator's
        // deliberate test against real alert-failure metrics. The outcome is
        // already durable on the delivery row, which is what the UI polls.
        return { deliveryId, delivered: false, test: true };
      }
      throw error; // surface to BullMQ retry/backoff
    }
  };
}

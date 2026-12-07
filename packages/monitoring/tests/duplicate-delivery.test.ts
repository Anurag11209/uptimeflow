import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import { createAlertDispatcher, type AlertJobData } from "../src/index.js";
import { createIntegrationDispatcher } from "../src/integrations/dispatcher.js";
import type { IntegrationJobData } from "../src/integrations/queue.js";

/**
 * One logical delivery per (organization, integration) per incident transition.
 *
 * An org-owned integration can be reached by two independent routes:
 *
 *   1. an alert channel bound to the monitor  → NotificationDelivery
 *   2. the org-wide event subscription        → IntegrationDelivery
 *
 * Both matched and both delivered, so one outage arrived at the endpoint twice.
 * A receiver that pages on `incident.opened` paged twice for one incident —
 * observed on a real receiver:
 *
 *   [1] 01:24:28.138Z  incident.opened  PAGE_ONCALL
 *   [2] 01:24:28.152Z  incident.opened  PAGE_ONCALL   ← same incident, 14ms later
 *
 * The losing route is recorded as SUPPRESSED rather than dropped: the operator
 * configured both routes and is entitled to see that both matched.
 */

const ORG = "org_1";
const INCIDENT = "01a24e1a-2d29-709e-b71d-85a5d8145afc";
const WEBHOOK_A = "018f5a2c-0000-7000-8000-00000000000a";
const WEBHOOK_B = "018f5a2c-0000-7000-8000-00000000000b";

interface ChannelRow {
  channelId: string;
  type: string;
  config: unknown;
}

/**
 * One fake backing BOTH dispatchers, so a test can run them in the order the
 * pipeline does — channel dispatch, then fan-out with its claims. Testing them
 * separately would never catch the duplicate, which only exists in the seam.
 */
function harness(opts: { channels?: ChannelRow[]; enabledWebhookIds?: string[] } = {}) {
  const notifications: Array<Record<string, unknown>> = [];
  const integrations: Array<Record<string, unknown>> = [];
  const alertJobs: AlertJobData[] = [];
  const integrationJobs: IntegrationJobData[] = [];

  const channelQueries: Array<Record<string, unknown>> = [];
  const prisma = {
    monitorChannel: {
      // Honours orderBy, because the dispatcher's deterministic-winner
      // guarantee IS the database ordering — a fake that ignored it would make
      // the ordering test pass on input order alone and prove nothing.
      findMany: async (args: Record<string, unknown>) => {
        channelQueries.push(args);
        const rows = (opts.channels ?? []).map((c) => ({
          channelId: c.channelId,
          channel: { type: c.type, config: c.config },
        }));
        const order = (args.orderBy as { channelId?: "asc" | "desc" } | undefined)?.channelId;
        if (order) {
          rows.sort((a, b) =>
            order === "asc"
              ? a.channelId.localeCompare(b.channelId)
              : b.channelId.localeCompare(a.channelId),
          );
        }
        return rows;
      },
    },
    notificationDelivery: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        notifications.push(data);
        return { id: `nd_${notifications.length}` };
      },
    },
    integrationDelivery: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        integrations.push(data);
        return { id: `id_${integrations.length}` };
      },
    },
    slackIntegration: { findMany: async () => [] },
    discordIntegration: { findMany: async () => [] },
    telegramIntegration: { findMany: async () => [] },
    msTeamsIntegration: { findMany: async () => [] },
    webhookIntegration: {
      findMany: async () => (opts.enabledWebhookIds ?? []).map((id) => ({ id })),
    },
  } as unknown as PrismaClient;

  const alerts = createAlertDispatcher({
    prisma,
    queue: { add: async (_n, data) => void alertJobs.push(data) },
  });
  const fanOut = createIntegrationDispatcher({
    prisma,
    queue: { add: async (_n, data) => void integrationJobs.push(data) },
    webUrl: "https://app.test",
  });

  /** Exactly what pipeline.ts does for one transition, in order. */
  async function transition(kind: "opened" | "resolved") {
    const channelResult = await alerts.dispatch({
      incidentId: INCIDENT,
      organizationId: ORG,
      monitorId: "mon_1",
      kind,
    });
    await fanOut.dispatchIncident({
      incidentId: INCIDENT,
      organizationId: ORG,
      monitorId: "mon_1",
      monitorName: "Acme API",
      kind,
      claimedIntegrations: channelResult.claims,
    });
    return channelResult;
  }

  return {
    prisma, alerts, fanOut, transition,
    notifications, integrations, alertJobs, integrationJobs, channelQueries,
  };
}

const channelFor = (id: string, channelId = "ch_1"): ChannelRow => ({
  channelId,
  type: "WEBHOOK",
  config: { integrationId: id },
});

/** Every request that would actually leave the process. */
const sends = (h: ReturnType<typeof harness>) => h.alertJobs.length + h.integrationJobs.length;

// ─── The three configurations ────────────────────────────────────────────────

describe("channel-only configuration", () => {
  it("delivers once, through the channel", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [] });
    await h.transition("opened");

    expect(h.alertJobs).toHaveLength(1);
    expect(h.integrationJobs).toHaveLength(0);
    expect(sends(h)).toBe(1);
    expect(h.notifications[0]!.status).toBe("PENDING");
  });
});

describe("subscription-only configuration", () => {
  it("delivers once, through the subscription", async () => {
    const h = harness({ channels: [], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");

    expect(h.alertJobs).toHaveLength(0);
    expect(h.integrationJobs).toHaveLength(1);
    expect(sends(h)).toBe(1);
    expect(h.integrations[0]!.status).toBe("PENDING");
  });

  it("is unaffected by an empty claim set", async () => {
    // Also the shape when alert channels are not configured at all.
    const h = harness({ channels: [], enabledWebhookIds: [WEBHOOK_A, WEBHOOK_B] });
    await h.transition("opened");
    expect(h.integrationJobs).toHaveLength(2);
  });
});

describe("overlapping configuration — both routes match", () => {
  it("delivers exactly once per transition", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");

    // The bug: this was 2.
    expect(sends(h)).toBe(1);
    expect(h.alertJobs).toHaveLength(1);
    expect(h.integrationJobs).toHaveLength(0);
  });

  it("preserves evidence that both routes matched", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");

    // Two rows, so the operator can see the subscription matched too.
    expect(h.notifications).toHaveLength(1);
    expect(h.integrations).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({ status: "PENDING", supersededByDeliveryId: null });
    expect(h.integrations[0]).toMatchObject({
      status: "SUPPRESSED",
      integrationId: WEBHOOK_A,
      // Points at the delivery that actually went out.
      supersededByDeliveryId: "nd_1",
    });
  });

  it("keeps the subscription's dedupeKey, so a replay is still idempotent", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    expect(h.integrations[0]!.dedupeKey).toBe(`incident:${INCIDENT}:opened:WEBHOOK:${WEBHOOK_A}`);
  });

  it("delivers once on the recovery as well as the outage", async () => {
    // The resolve must not be suppressed by the open. NotificationDelivery does
    // not record which transition it belongs to, so a fan-out that re-queried
    // by incidentId would find the open's row and silence the recovery.
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    await h.transition("resolved");

    expect(h.alertJobs.map((j) => j.kind)).toEqual(["opened", "resolved"]);
    expect(h.integrationJobs).toHaveLength(0);
    expect(sends(h)).toBe(2);
  });

  it("does not count a suppressed row as enqueued", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    const result = await h.transition("opened");
    expect(result.enqueued).toBe(1);
    expect(result.claims.get(`WEBHOOK:${WEBHOOK_A}`)).toBe("nd_1");
  });
});

// ─── Independence ────────────────────────────────────────────────────────────

describe("separate integrations stay independent", () => {
  it("delivers to both when they share a URL", async () => {
    // Matched on integration id, never on endpoint. Two integrations pointing
    // at one gateway are two rows the operator created separately, with
    // separate secrets and verification state.
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A, WEBHOOK_B] });
    await h.transition("opened");

    expect(sends(h)).toBe(2);
    expect(h.alertJobs).toHaveLength(1); // A, via the channel
    expect(h.integrationJobs).toHaveLength(1); // B, via its subscription
    expect(h.integrationJobs[0]!.integrationId).toBe(WEBHOOK_B);
    // Only A's subscription was suppressed.
    const suppressed = h.integrations.filter((d) => d.status === "SUPPRESSED");
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]!.integrationId).toBe(WEBHOOK_A);
  });

  it("does not suppress a subscription for a channel bound to a different integration", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_B)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    expect(sends(h)).toBe(2);
    expect(h.integrations[0]!.status).toBe("PENDING");
  });
});

describe("channels that are their own destination never collapse", () => {
  it("keeps both email channels", async () => {
    const h = harness({
      channels: [
        { channelId: "ch_1", type: "EMAIL", config: { to: "a@example.test" } },
        { channelId: "ch_2", type: "EMAIL", config: { to: "b@example.test" } },
      ],
    });
    await h.transition("opened");
    expect(h.alertJobs).toHaveLength(2);
    expect(h.notifications.every((d) => d.status === "PENDING")).toBe(true);
  });

  it("keeps a legacy inline-url webhook channel alongside a subscription", async () => {
    // An inline-url channel is not backed by an integration, so the fan-out
    // cannot be reaching the same row — even if the URLs happen to match.
    const h = harness({
      channels: [{ channelId: "ch_1", type: "WEBHOOK", config: { url: "https://legacy.test/hook" } }],
      enabledWebhookIds: [WEBHOOK_A],
    });
    await h.transition("opened");
    expect(sends(h)).toBe(2);
    expect(h.integrations[0]!.status).toBe("PENDING");
  });
});

describe("two channels pointing at one integration", () => {
  it("delivers once and records the duplicate", async () => {
    // Same (org, integration) by a different route into the same bug.
    const h = harness({
      channels: [channelFor(WEBHOOK_A, "ch_1"), channelFor(WEBHOOK_A, "ch_2")],
      enabledWebhookIds: [],
    });
    await h.transition("opened");

    expect(h.alertJobs).toHaveLength(1);
    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[0]).toMatchObject({ status: "PENDING", channelId: "ch_1" });
    expect(h.notifications[1]).toMatchObject({
      status: "SUPPRESSED",
      channelId: "ch_2",
      supersededByDeliveryId: "nd_1",
    });
  });

  it("asks the database for a deterministic order, and picks the same winner every transition", async () => {
    // Without an explicit ORDER BY, which of two channels wins is whatever
    // order the rows happen to come back in — so an integration's delivery
    // history would alternate between two channels across transitions.
    const h = harness({ channels: [channelFor(WEBHOOK_A, "ch_2"), channelFor(WEBHOOK_A, "ch_1")] });
    await h.transition("opened");
    await h.transition("resolved");

    expect(h.channelQueries[0]!.orderBy).toEqual({ channelId: "asc" });
    expect(h.alertJobs.map((j) => j.channelId)).toEqual(["ch_1", "ch_1"]);
  });
});

// ─── Retries and tests are untouched ─────────────────────────────────────────

describe("retries are preserved", () => {
  it("leaves attempts at 0 on a queued delivery, for the worker to count up", async () => {
    // Dedupe happens at DISPATCH. Retrying a failed send is the queue's job and
    // is unaffected: one job is enqueued, and it keeps all its attempts.
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    expect(h.notifications[0]).toMatchObject({ status: "PENDING", attempts: 0 });
  });

  it("records no attempt against a suppressed row", async () => {
    // Nothing was sent, so nothing was attempted — a suppressed row must never
    // look like a failure to retry.
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    expect(h.integrations[0]!.status).toBe("SUPPRESSED");
    expect(h.integrations[0]!.attempts ?? 0).toBe(0);
  });
});

describe("operator-initiated test sends stay independent", () => {
  it("dispatches every integration test, with no dedupe between them", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    const event = {
      event: "test" as const,
      title: "Test",
      status: "TEST",
      timestamp: "2026-12-07T02:00:00.000Z",
    };

    const first = await h.fanOut.dispatchTest({
      organizationId: ORG,
      integrationType: "WEBHOOK",
      integrationId: WEBHOOK_A,
      event,
    });
    const second = await h.fanOut.dispatchTest({
      organizationId: ORG,
      integrationType: "WEBHOOK",
      integrationId: WEBHOOK_A,
      event,
    });

    expect(first).not.toBe(second);
    expect(h.integrationJobs).toHaveLength(2);
    // No dedupeKey at all, so two tests can never collide.
    expect(h.integrations.every((d) => d.dedupeKey === undefined)).toBe(true);
    expect(h.integrations.every((d) => d.status === "PENDING")).toBe(true);
  });

  it("still dispatches a test after an incident suppressed the subscription", async () => {
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");
    expect(h.integrationJobs).toHaveLength(0);

    await h.fanOut.dispatchTest({
      organizationId: ORG,
      integrationType: "WEBHOOK",
      integrationId: WEBHOOK_A,
      event: { event: "test", title: "Test", status: "TEST", timestamp: "2026-12-07T02:00:00.000Z" },
    });
    expect(h.integrationJobs).toHaveLength(1);
  });
});

describe("non-incident fan-outs are unaffected", () => {
  it("delivers a maintenance event to a claimed integration", async () => {
    // Claims describe ONE incident transition. Acks and maintenance are not
    // produced by the channel route at all, so they must never be suppressed.
    const h = harness({ channels: [channelFor(WEBHOOK_A)], enabledWebhookIds: [WEBHOOK_A] });
    await h.transition("opened");

    await h.fanOut.dispatchEvent({
      organizationId: ORG,
      eventName: "maintenance.created",
      dedupeBase: "maint:1",
      event: {
        event: "maintenance.created",
        title: "Planned maintenance",
        status: "SCHEDULED",
        timestamp: "2026-12-07T02:00:00.000Z",
      },
    });
    expect(h.integrationJobs).toHaveLength(1);
    expect(h.integrationJobs[0]!.event.event).toBe("maintenance.created");
  });
});

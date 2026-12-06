import type { Job } from "bullmq";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import {
  ALERT_JOB_NAME,
  ALERT_TEST_JOB_NAME,
  createAlertProcessor,
  type AlertJobData,
  type AlertPayload,
  type AlertTransport,
} from "../src/index.js";

/**
 * Operator test sends ride the real alert queue, worker and transport map, so
 * they are processed by the same function as a genuine incident alert. These
 * cover the two places that must differ (payload source, timeline write) and
 * the two that must not (transport selection, delivery bookkeeping).
 */

const testDelivery = {
  id: "del_test",
  status: "PENDING",
  channel: {
    id: "ch_1",
    organizationId: "org_1",
    type: "EMAIL",
    name: "Ops Email",
    config: { email: "ops@example.com" },
  },
  // A test send has no incident. The real-alert path treats that as
  // unprocessable; the test path must not.
  incident: null,
};

function mockPrisma(delivery: unknown) {
  const updates: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const prisma = {
    notificationDelivery: {
      findUnique: async () => delivery,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        return {};
      },
    },
    incidentEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        events.push(data);
        return {};
      },
    },
  } as unknown as PrismaClient;
  return { prisma, updates, events };
}

function job(name: string, data: Partial<AlertJobData> = {}): Job<AlertJobData> {
  return {
    name,
    data: {
      deliveryId: "del_test",
      incidentId: null,
      channelId: "ch_1",
      organizationId: "org_1",
      kind: "opened",
      ...data,
    },
  } as Job<AlertJobData>;
}

describe("test send — provider accepts", () => {
  it("records SENT with the provider message id and writes no timeline entry", async () => {
    const { prisma, updates, events } = mockPrisma(testDelivery);
    const sent: AlertPayload[] = [];
    const transport: AlertTransport = async (_channel, payload) => {
      sent.push(payload);
      return { providerMessageId: "ses-abc123" };
    };

    const result = await createAlertProcessor({ prisma, transports: { EMAIL: transport } })(
      job(ALERT_TEST_JOB_NAME),
    );

    expect(result).toMatchObject({ deliveryId: "del_test", delivered: true, test: true });
    // SENT, not DELIVERED: acceptance by the provider is all we can observe.
    expect(updates.at(-1)).toMatchObject({ status: "SENT", providerMessageId: "ses-abc123" });
    expect(updates.some((u) => u.status === "SENDING")).toBe(true);
    // No incident exists, so no NOTIFICATION_SENT entry may be written —
    // a synthetic one would pollute real incident history.
    expect(events).toHaveLength(0);
  });

  it("sends a clearly-marked test payload through the channel's real transport", async () => {
    const { prisma } = mockPrisma(testDelivery);
    const sent: AlertPayload[] = [];
    const transport: AlertTransport = async (_channel, payload) => {
      sent.push(payload);
      return { providerMessageId: null };
    };

    await createAlertProcessor({ prisma, transports: { EMAIL: transport } })(
      job(ALERT_TEST_JOB_NAME),
    );

    expect(sent).toHaveLength(1);
    // "TEST" drives the subject prefix, so it can never read as a real page.
    expect(sent[0]!.severity).toBe("TEST");
    expect(sent[0]!.title).toContain("Test alert");
    expect(sent[0]!.kind).toBe("opened");
    expect(sent[0]!.summary).toContain("No incident was created");
  });
});

describe("test send — provider rejects", () => {
  it("records FAILED with a credential-redacted error and does not throw", async () => {
    const { prisma, updates } = mockPrisma({
      ...testDelivery,
      channel: { ...testDelivery.channel, type: "WEBHOOK", config: { url: "https://hooks.test" } },
    });
    const transport: AlertTransport = async () => {
      throw new Error("POST https://hooks.slack.com/services/T1/B2/supersecrettoken failed: 404");
    };

    // A test is enqueued with attempts=1, so rethrowing would only mark the job
    // failed and count an operator's deliberate test as a real alert failure.
    const result = await createAlertProcessor({ prisma, transports: { WEBHOOK: transport } })(
      job(ALERT_TEST_JOB_NAME),
    );

    expect(result).toMatchObject({ delivered: false, test: true });
    const failed = updates.at(-1)!;
    expect(failed.status).toBe("FAILED");
    expect(String(failed.lastError)).toContain("404");
    expect(String(failed.lastError)).toContain("hooks.slack.com");
    expect(String(failed.lastError)).not.toContain("supersecrettoken");
  });

  it("records FAILED when the channel type has no transport at all", async () => {
    const { prisma, updates } = mockPrisma({
      ...testDelivery,
      channel: { ...testDelivery.channel, type: "SMS" },
    });

    const result = await createAlertProcessor({ prisma, transports: {} })(
      job(ALERT_TEST_JOB_NAME),
    );

    expect(result.skipped).toBe("no_transport");
    expect(updates.at(-1)).toMatchObject({ status: "FAILED" });
  });
});

describe("real alerts are unaffected", () => {
  it("still requires an incident and still writes a timeline entry", async () => {
    const withIncident = {
      ...testDelivery,
      id: "del_real",
      incident: {
        id: "inc_1",
        title: "Acme API is down",
        summary: "connect ECONNREFUSED",
        severity: "MAJOR",
        startedAt: new Date(),
        resolvedAt: null,
        monitor: { name: "Acme API" },
      },
    };
    const { prisma, updates, events } = mockPrisma(withIncident);
    const transport: AlertTransport = async () => ({ providerMessageId: "m1" });

    const result = await createAlertProcessor({ prisma, transports: { EMAIL: transport } })(
      job(ALERT_JOB_NAME, { deliveryId: "del_real", incidentId: "inc_1" }),
    );

    expect(result).toMatchObject({ delivered: true });
    expect(result.test).toBeUndefined();
    expect(updates.at(-1)).toMatchObject({ status: "DELIVERED" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ incidentId: "inc_1", type: "NOTIFICATION_SENT" });
  });

  it("discards a real alert whose incident is gone", async () => {
    const { prisma } = mockPrisma({ ...testDelivery, incident: null });
    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "m" }) },
    })(job(ALERT_JOB_NAME, { incidentId: "inc_gone" }));

    expect(result.skipped).toBe("no_delivery");
  });

  it("still rethrows a real alert failure so BullMQ retries it", async () => {
    const withIncident = {
      ...testDelivery,
      incident: {
        id: "inc_1",
        title: "down",
        summary: "refused",
        severity: "MAJOR",
        startedAt: new Date(),
        resolvedAt: null,
        monitor: { name: "Acme API" },
      },
    };
    const { prisma } = mockPrisma(withIncident);
    const transport: AlertTransport = async () => {
      throw new Error("provider exploded");
    };

    await expect(
      createAlertProcessor({ prisma, transports: { EMAIL: transport } })(
        job(ALERT_JOB_NAME, { incidentId: "inc_1" }),
      ),
    ).rejects.toThrow(/provider exploded/);
  });

  it("skips an already-accepted delivery whichever kind it is", async () => {
    const { prisma, updates } = mockPrisma({ ...testDelivery, status: "SENT" });
    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "m" }) },
    })(job(ALERT_TEST_JOB_NAME));

    expect(result.skipped).toBe("already_delivered");
    expect(updates).toHaveLength(0);
  });
});

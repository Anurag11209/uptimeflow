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

const TESTED_REVISION = 0;
const ADDRESS_A = { email: "ops@example.com" };
const ADDRESS_B = { email: "someone-else@example.com" };

const testDelivery = {
  id: "del_test",
  status: "PENDING",
  channel: {
    id: "ch_1",
    organizationId: "org_1",
    type: "EMAIL",
    name: "Ops Email",
    config: ADDRESS_A,
    // The destination revision this delivery was dispatched against.
    destinationRevision: TESTED_REVISION,
  },
  // A test send has no incident. The real-alert path treats that as
  // unprocessable; the test path must not.
  incident: null,
};

/**
 * The channel row as the database holds it, separate from the snapshot the
 * delivery was loaded with. Keeping the two apart is the whole point: a test
 * proves something about the configuration it was sent to, not about whatever
 * the row contains by the time the result is recorded.
 */
interface ChannelRow {
  id: string;
  organizationId: string;
  config: unknown;
  destinationRevision: number;
  deletedAt: Date | null;
  verifiedAt: Date | null;
}

function mockPrisma(delivery: unknown, channelRow?: ChannelRow) {
  const updates: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const channelUpdates: Array<Record<string, unknown>> = [];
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
    alertChannel: {
      // Applies exactly the predicate Postgres would: the row is only touched
      // when every filter matches, including the updatedAt version token.
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id: string;
          organizationId: string;
          deletedAt: null;
          destinationRevision: number;
        };
        data: { verifiedAt: Date };
      }) => {
        channelUpdates.push({ where, data });
        if (!channelRow) return { count: 0 };
        const matches =
          channelRow.id === where.id &&
          channelRow.organizationId === where.organizationId &&
          channelRow.deletedAt === null &&
          channelRow.destinationRevision === where.destinationRevision;
        if (!matches) return { count: 0 };
        channelRow.verifiedAt = data.verifiedAt;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;
  return { prisma, updates, events, channelUpdates, channelRow };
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
    const { prisma, updates, events } = mockPrisma(testDelivery, channelRowAt(TESTED_REVISION));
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
    // Was "opened", which is how a test reached receivers as incident.opened.
    expect(sent[0]!.kind).toBe("test");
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

// ─── Destination verification ─────────────────────────────────────────────────

function channelRowAt(destinationRevision: number, config: unknown = ADDRESS_A): ChannelRow {
  return {
    id: "ch_1",
    organizationId: "org_1",
    config,
    destinationRevision,
    deletedAt: null,
    verifiedAt: null,
  };
}

describe("verification is recorded by the worker, not by polling", () => {
  it("marks the channel verified without anyone fetching the status", async () => {
    // The dashboard can be closed the instant the test is queued. Verification
    // is a fact about the send, so the process that sent it records it.
    const row = channelRowAt(TESTED_REVISION);
    const { prisma, channelUpdates } = mockPrisma(testDelivery, row);

    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "ses-1" }) },
    })(job(ALERT_TEST_JOB_NAME));

    expect(result.verifiedChannel).toBe(true);
    expect(row.verifiedAt).toBeInstanceOf(Date);
    // Exactly one conditional write, carrying the version token.
    expect(channelUpdates).toHaveLength(1);
    expect(channelUpdates[0]!.where).toMatchObject({
      id: "ch_1",
      organizationId: "org_1",
      deletedAt: null,
      destinationRevision: TESTED_REVISION,
    });
  });

  it("scopes the stamp to the channel's own organization", async () => {
    const row = { ...channelRowAt(TESTED_REVISION), organizationId: "org_2" };
    const { prisma } = mockPrisma(testDelivery, row);

    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "m" }) },
    })(job(ALERT_TEST_JOB_NAME));

    expect(result.verifiedChannel).toBe(false);
    expect(row.verifiedAt).toBeNull();
  });

  it("does not verify a channel that was deleted during the test", async () => {
    const row = { ...channelRowAt(TESTED_REVISION), deletedAt: new Date() };
    const { prisma } = mockPrisma(testDelivery, row);

    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "m" }) },
    })(job(ALERT_TEST_JOB_NAME));

    expect(result.verifiedChannel).toBe(false);
    expect(row.verifiedAt).toBeNull();
  });

  it("records no verification when the provider rejected the message", async () => {
    const row = channelRowAt(TESTED_REVISION);
    const { prisma, channelUpdates } = mockPrisma(testDelivery, row);

    await createAlertProcessor({
      prisma,
      transports: {
        EMAIL: async () => {
          throw new Error("MessageRejected");
        },
      },
    })(job(ALERT_TEST_JOB_NAME));

    expect(channelUpdates).toHaveLength(0);
    expect(row.verifiedAt).toBeNull();
  });
});

describe("a late result for address A never verifies replacement address B", () => {
  it("declines to stamp when the destination was swapped mid-test", async () => {
    // Timeline: the test is sent to address A, then the operator repoints the
    // channel at address B (which bumps updatedAt), and only then does the
    // result come back. Stamping now would claim B is reachable on the strength
    // of a message that only ever arrived at A.
    const swapped: ChannelRow = {
      id: "ch_1",
      organizationId: "org_1",
      config: ADDRESS_B,
      // The destination moved, so the revision advanced past the tested one.
      destinationRevision: TESTED_REVISION + 1,
      deletedAt: null,
      verifiedAt: null,
    };
    const { prisma, updates, channelUpdates } = mockPrisma(testDelivery, swapped);

    const sent: AlertPayload[] = [];
    const result = await createAlertProcessor({
      prisma,
      transports: {
        EMAIL: async (_channel, p) => {
          sent.push(p);
          return { providerMessageId: "ses-late" };
        },
      },
    })(job(ALERT_TEST_JOB_NAME));

    // The send itself succeeded and is recorded — that part is true.
    expect(result).toMatchObject({ delivered: true, test: true });
    expect(updates.at(-1)).toMatchObject({ status: "SENT" });

    // But address B is NOT verified, and still holds no verifiedAt.
    expect(result.verifiedChannel).toBe(false);
    expect(swapped.config).toEqual(ADDRESS_B);
    expect(swapped.verifiedAt).toBeNull();

    // The attempt was made and refused by the predicate, not skipped — the
    // guard is what protected us, so it must actually have run.
    expect(channelUpdates).toHaveLength(1);
    expect(channelUpdates[0]!.where).toMatchObject({ destinationRevision: TESTED_REVISION });
  });

  it("verifies address A when nothing changed, proving the guard is not vacuous", async () => {
    // Same shape as above with one difference: no edit. If this did not stamp,
    // the test above would pass for the wrong reason.
    const unchanged = channelRowAt(TESTED_REVISION, ADDRESS_A);
    const { prisma } = mockPrisma(testDelivery, unchanged);

    const result = await createAlertProcessor({
      prisma,
      transports: { EMAIL: async () => ({ providerMessageId: "ses-1" }) },
    })(job(ALERT_TEST_JOB_NAME));

    expect(result.verifiedChannel).toBe(true);
    expect(unchanged.verifiedAt).toBeInstanceOf(Date);
  });
});

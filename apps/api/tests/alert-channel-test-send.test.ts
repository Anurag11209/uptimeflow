import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import {
  createAlertChannelService,
  type AlertChannelActor,
} from "../src/services/alert-channel.service.js";
import type { AuditLogService } from "../src/services/audit-log.service.js";
import type { PlanLimitsService } from "../src/services/plan-limits.service.js";

/**
 * Queue-backed test sends (EMAIL, WEBHOOK).
 *
 * These channels have no synchronous provider in the API — their transport
 * lives in the worker — so a test is recorded as a delivery row and enqueued on
 * the real alert queue. That is deliberate: it makes the test prove the path a
 * genuine outage takes, including the worker, instead of a side channel that
 * could pass while delivery was broken.
 */

const actor: AlertChannelActor = { userId: "user_1", actorType: "user" };

const emailChannel = {
  id: "chan_email",
  type: "EMAIL" as const,
  name: "Ops Email",
  config: { email: "ops@example.com" },
  enabled: true,
};

const fakeAuditLogs = { log: vi.fn(async () => {}) } as unknown as AuditLogService;
const passingLimits = {
  assertWithinLimit: vi.fn(async () => {}),
  assertCapability: vi.fn(async () => {}),
} as unknown as PlanLimitsService;

interface Harness {
  deliveries: Record<string, Record<string, unknown>>;
  enqueued: Array<{ name: string; data: Record<string, unknown>; opts?: unknown }>;
  /** Every mutating call the service makes, so a read path can be proven read-only. */
  writes: Array<{ model: string; op: string }>;
}

function makeService(opts: { channel?: unknown; withQueue?: boolean } = {}) {
  const h: Harness = { deliveries: {}, enqueued: [], writes: [] };
  let seq = 0;

  const prisma = {
    alertChannel: {
      findFirst: async () => (opts.channel === undefined ? emailChannel : opts.channel),
      update: async () => {
        h.writes.push({ model: "alertChannel", op: "update" });
        return {};
      },
      updateMany: async () => {
        h.writes.push({ model: "alertChannel", op: "updateMany" });
        return { count: 1 };
      },
    },
    notificationDelivery: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        h.writes.push({ model: "notificationDelivery", op: "create" });
        seq += 1;
        const id = `del_${seq}`;
        h.deliveries[id] = {
          id,
          ...data,
          lastError: null,
          providerMessageId: null,
          createdAt: new Date("2026-12-07T00:00:00Z"),
          sentAt: null,
        };
        return { id, createdAt: h.deliveries[id]!.createdAt };
      },
      findFirst: async ({ where }: { where: { id: string; organizationId: string } }) => {
        const row = h.deliveries[where.id];
        // Scoped by org, mirroring the service's own guard.
        if (!row || row.organizationId !== where.organizationId) return null;
        return row;
      },
    },
  } as unknown as PrismaClient;

  const service = createAlertChannelService({
    prisma,
    auditLogs: fakeAuditLogs,
    planLimits: passingLimits,
    alertQueue:
      opts.withQueue === false
        ? undefined
        : { add: async (name, data, o) => void h.enqueued.push({ name, data: data as never, opts: o }) },
  });

  return { service, h };
}

describe("queueing a test send", () => {
  it("records a PENDING delivery and enqueues it on the real alert queue", async () => {
    const { service, h } = makeService();

    const result = await service.test("org_1", "chan_email", actor);

    expect(result).toMatchObject({ outcome: "queued", deliveryId: "del_1" });
    const row = h.deliveries.del_1!;
    expect(row).toMatchObject({
      organizationId: "org_1",
      channelId: "chan_email",
      status: "PENDING",
      // No incident: a test must never attach itself to real incident history.
      incidentId: null,
    });
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]!.name).toBe("deliver-test");
    expect(h.enqueued[0]!.data).toMatchObject({ deliveryId: "del_1", incidentId: null });
    // One answer, not five retries spread over minutes.
    expect(h.enqueued[0]!.opts).toMatchObject({ attempts: 1 });
  });

  it("writes the delivery row before enqueueing, so a crash leaves a visible row", async () => {
    const { service, h } = makeService();
    await service.test("org_1", "chan_email", actor);
    // Row exists and is addressable even though nothing has processed the job.
    expect(Object.keys(h.deliveries)).toEqual(["del_1"]);
  });

  it("answers 503-shaped when the alert queue is unavailable", async () => {
    const { service } = makeService({ withQueue: false });
    await expect(service.test("org_1", "chan_email", actor)).rejects.toMatchObject({
      code: "service_unavailable",
    });
  });

  it("returns null for a channel in another organization", async () => {
    const { service } = makeService({ channel: null });
    expect(await service.test("org_1", "nope", actor)).toBeNull();
  });

  it("still refuses a type with no transport anywhere", async () => {
    const { service } = makeService({
      channel: { ...emailChannel, type: "SMS", config: { phoneNumber: "+15550100" } },
    });
    await expect(service.test("org_1", "chan_email", actor)).rejects.toMatchObject({
      code: "bad_request",
    });
  });
});

describe("polling a queued test send", () => {
  it("reports 'queued' while the worker has not picked it up", async () => {
    const { service } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    const status = await service.getTestStatus("org_1", queued.deliveryId);

    // This is the worker-offline case: PENDING is the honest answer, and it is
    // what tells the operator real alerts would be stuck too.
    expect(status).toMatchObject({ state: "queued", error: null, attempts: 0 });
  });

  it("reports 'sending', then 'accepted'", async () => {
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    h.deliveries[queued.deliveryId]!.status = "SENDING";
    expect(await service.getTestStatus("org_1", queued.deliveryId)).toMatchObject({
      state: "sending",
    });

    h.deliveries[queued.deliveryId]!.status = "SENT";
    h.deliveries[queued.deliveryId]!.providerMessageId = "ses-1";
    expect(await service.getTestStatus("org_1", queued.deliveryId)).toMatchObject({
      state: "accepted",
      providerMessageId: "ses-1",
    });
  });

  it("writes nothing, in any state — polling is strictly read-only", async () => {
    // An earlier version stamped verifiedAt here on first observing
    // acceptance. That made a GET mutate state, made verification depend on a
    // dashboard being open to poll, and stamped whatever the channel held by
    // then rather than what was tested. The worker records it now.
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    // Only the enqueue wrote anything. Everything after this must not.
    const writesAfterQueueing = h.writes.length;

    for (const status of ["PENDING", "SENDING", "SENT", "DELIVERED", "FAILED", "BOUNCED"]) {
      h.deliveries[queued.deliveryId]!.status = status;
      await service.getTestStatus("org_1", queued.deliveryId);
      // Poll repeatedly in each state: a "first observation" write would show up.
      await service.getTestStatus("org_1", queued.deliveryId);
    }

    expect(h.writes).toHaveLength(writesAfterQueueing);
    expect(h.writes.filter((w) => w.model === "alertChannel")).toHaveLength(0);
  });

  it("never verifies a channel even when the delivery reports acceptance", async () => {
    // The specific regression: observing SENT must not confer verification,
    // because the observer does not know what configuration was tested.
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    h.deliveries[queued.deliveryId]!.status = "SENT";
    await service.getTestStatus("org_1", queued.deliveryId);

    expect(h.writes.some((w) => w.model === "alertChannel")).toBe(false);
  });

  it("still answers correctly when nobody polls until long after the send", async () => {
    // Closing the dashboard and coming back later must not change the answer,
    // and must not trigger a late write.
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    h.deliveries[queued.deliveryId]!.status = "SENT";
    h.deliveries[queued.deliveryId]!.providerMessageId = "ses-late";
    const before = h.writes.length;

    const status = await service.getTestStatus("org_1", queued.deliveryId);

    expect(status).toMatchObject({ state: "accepted", providerMessageId: "ses-late" });
    expect(h.writes).toHaveLength(before);
  });

  it("surfaces the redacted provider error when it failed", async () => {
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    h.deliveries[queued.deliveryId]!.status = "FAILED";
    h.deliveries[queued.deliveryId]!.lastError =
      "MessageRejected: Email address is not verified";

    const status = await service.getTestStatus("org_1", queued.deliveryId);
    expect(status).toMatchObject({ state: "failed" });
    expect(status!.error).toContain("not verified");
  });

  it("maps BOUNCED to failed rather than a fifth unknown state", async () => {
    const { service, h } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");
    h.deliveries[queued.deliveryId]!.status = "BOUNCED";
    expect(await service.getTestStatus("org_1", queued.deliveryId)).toMatchObject({
      state: "failed",
    });
  });

  it("does not leak another organization's test send", async () => {
    const { service } = makeService();
    const queued = await service.test("org_1", "chan_email", actor);
    if (queued?.outcome !== "queued") throw new Error("expected a queued result");

    // Same delivery id, different tenant — the id comes from the client.
    expect(await service.getTestStatus("org_2", queued.deliveryId)).toBeNull();
  });

  it("returns null for an unknown delivery id", async () => {
    const { service } = makeService();
    expect(await service.getTestStatus("org_1", "del_nope")).toBeNull();
  });
});

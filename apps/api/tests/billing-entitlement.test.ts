import { describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@backend-uptime/db";
import {
  createBillingWebhookService,
  type StripeEventLike,
} from "../src/services/billing-webhook.service.js";
import { createPlanLimitsService, isEntitledStatus } from "../src/services/plan-limits.service.js";

/**
 * Regression: plan limits followed the plan named on the subscription row and
 * never looked at its status. Stripe names the plan as soon as checkout starts
 * (`customer.subscription.created`, status `incomplete`) and keeps naming it
 * when the payment fails, so an organization got a paid plan's limits — more
 * monitors and seats, SMS, custom domains — without ever paying.
 *
 * These tests feed Stripe event sequences through the real webhook service and
 * read the result through the real plan-limits service, over one in-memory row.
 */

const ORG = "org_1";

const plan = (over: Record<string, unknown>) => ({
  ssoEnabled: false,
  advancedAnalytics: false,
  voiceEnabled: false,
  ...over,
});
const FREE = plan({
  id: "plan_free",
  tier: "FREE",
  name: "Free",
  stripePriceId: null,
  monitorLimit: 10,
  seatLimit: 1,
  statusPageLimit: 1,
  smsEnabled: false,
  customDomainsEnabled: false,
  meteredAllowances: { sms: 0 },
});
const GROWTH = plan({
  id: "plan_growth",
  tier: "GROWTH",
  name: "Growth",
  stripePriceId: "price_growth",
  monitorLimit: 250,
  seatLimit: 20,
  statusPageLimit: 10,
  smsEnabled: true,
  customDomainsEnabled: true,
  meteredAllowances: { sms: 500 },
});
const PLANS = [FREE, GROWTH];

interface Row {
  id: string;
  organizationId: string;
  plan: string;
  planId?: string | null;
  status: string;
  monitorLimit: number | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  [key: string]: unknown;
}

function makeBilling(initial?: Partial<Row>, opts: { organizationExists?: boolean } = {}) {
  let row: Row | null = initial
    ? { id: "sub_row", organizationId: ORG, plan: "FREE", status: "TRIALING", monitorLimit: null, ...initial }
    : null;
  const eventIds = new Set<string>();

  const tx = {
    // The per-organization row lock taken by the webhook service.
    $queryRaw: async () => (opts.organizationExists === false ? [] : [{ id: ORG }]),
    subscription: {
      findUnique: async () =>
        row ? { ...row, billingPlan: PLANS.find((p) => p.id === row!.planId) ?? null } : null,
      findFirst: async ({ where }: { where: { stripeCustomerId?: string } }) =>
        row && row.stripeCustomerId === where.stripeCustomerId ? row : null,
      upsert: async ({ update, create }: { update: Partial<Row>; create: Partial<Row> }) => {
        row = row ? { ...row, ...update } : ({ id: "sub_row", monitorLimit: null, ...create } as Row);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { status?: string | { in: string[] } };
        data: Partial<Row>;
      }) => {
        const matches =
          row !== null &&
          (where.status === undefined ||
            (typeof where.status === "string"
              ? row.status === where.status
              : where.status.in.includes(row.status)));
        if (!matches) return { count: 0 };
        row = { ...row!, ...data };
        return { count: 1 };
      },
    },
    billingPlan: {
      findFirst: async ({ where }: { where: { stripePriceId?: string } }) =>
        PLANS.find((p) => p.stripePriceId === where.stripePriceId) ?? null,
      findUnique: async ({ where }: { where: { tier?: string } }) =>
        PLANS.find((p) => p.tier === where.tier) ?? null,
    },
    invoiceEvent: {
      create: async ({ data }: { data: { stripeEventId: string } }) => {
        if (eventIds.has(data.stripeEventId)) {
          throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "test",
          });
        }
        eventIds.add(data.stripeEventId);
        return data;
      },
    },
  };
  const prisma = {
    ...tx,
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as PrismaClient;

  const webhooks = createBillingWebhookService({ prisma });
  const limits = createPlanLimitsService({ prisma });
  return {
    send: (event: StripeEventLike) => webhooks.handleEvent(event),
    tier: async () => (await limits.getEffectiveLimits(ORG)).tier,
    limits: () => limits.getEffectiveLimits(ORG),
    row: () => row,
    eventIds,
  };
}

let seq = 0;

/** A `customer.subscription.*` event for the GROWTH price, as Stripe sends it. */
function subscription(
  kind: "created" | "updated" | "deleted",
  status: string,
  over: Record<string, unknown> = {},
): StripeEventLike {
  return {
    id: `evt_${++seq}`,
    type: `customer.subscription.${kind}`,
    data: {
      object: {
        id: "sub_B",
        customer: "cus_1",
        status,
        metadata: { organizationId: ORG },
        items: { data: [{ price: { id: "price_growth" }, quantity: 1 }] },
        ...over,
      },
    },
  };
}

function invoice(kind: "payment_succeeded" | "payment_failed"): StripeEventLike {
  return {
    id: `evt_${++seq}`,
    type: `invoice.${kind}`,
    data: { object: { id: `in_${seq}`, customer: "cus_1", amount_due: 9900, currency: "usd" } },
  };
}

describe("a checkout that is never paid for grants nothing", () => {
  it("stays on FREE when the subscription is created incomplete", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));

    expect(b.row()).toMatchObject({ plan: "GROWTH", status: "INCOMPLETE" });
    expect(await b.tier()).toBe("FREE");
    const limits = await b.limits();
    expect(limits.monitorLimit).toBe(10);
    expect(limits.seatLimit).toBe(1);
    expect(limits.smsEnabled).toBe(false);
    expect(limits.customDomainsEnabled).toBe(false);
  });

  it("stays on FREE when the first payment fails", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));
    await b.send(invoice("payment_failed"));

    // Not PAST_DUE: that is the retry window of a subscription that was paid.
    expect(b.row()!.status).toBe("INCOMPLETE");
    expect(await b.tier()).toBe("FREE");
  });

  it("stays on FREE after the unpaid checkout expires", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));
    await b.send(invoice("payment_failed"));
    await b.send(subscription("updated", "incomplete_expired"));

    expect(await b.tier()).toBe("FREE");
  });

  it("does not let an unrelated paid invoice activate an unpaid subscription", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));
    await b.send(invoice("payment_succeeded"));

    expect(b.row()!.status).toBe("INCOMPLETE");
    expect(await b.tier()).toBe("FREE");
  });
});

describe("a paid subscription keeps its plan", () => {
  it("grants the plan once Stripe reports it active", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));
    expect(await b.tier()).toBe("FREE");

    await b.send(subscription("updated", "active"));
    expect(b.row()).toMatchObject({ plan: "GROWTH", status: "ACTIVE" });
    expect(await b.tier()).toBe("GROWTH");
    expect((await b.limits()).monitorLimit).toBe(250);
  });

  it("is not undone by the initial event arriving late", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "active"));
    await b.send(subscription("created", "incomplete"));

    expect(b.row()!.status).toBe("ACTIVE");
    expect(await b.tier()).toBe("GROWTH");
  });

  it("is not undone when the late event follows a payment-succeeded invoice", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "active"));
    await b.send(invoice("payment_succeeded"));
    await b.send(subscription("created", "incomplete"));

    expect(await b.tier()).toBe("GROWTH");
  });

  it("keeps the plan through Stripe's retry window, and loses it when retries run out", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "active"));

    await b.send(invoice("payment_failed"));
    expect(b.row()!.status).toBe("PAST_DUE");
    expect(await b.tier()).toBe("GROWTH");

    await b.send(subscription("updated", "unpaid"));
    expect(await b.tier()).toBe("FREE");

    await b.send(subscription("updated", "active"));
    expect(await b.tier()).toBe("GROWTH");
  });

  it("returns to ACTIVE when a past-due invoice is paid", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "past_due"));
    await b.send(invoice("payment_succeeded"));

    expect(b.row()!.status).toBe("ACTIVE");
    expect(await b.tier()).toBe("GROWTH");
  });

  it("keeps the plan while trialing", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "trialing"));
    expect(await b.tier()).toBe("GROWTH");
  });
});

describe("subscriptions that stopped being paid for", () => {
  it.each(["unpaid", "paused", "canceled", "incomplete_expired", "something_new"])(
    "status %s falls back to FREE",
    async (status) => {
      const b = makeBilling();
      await b.send(subscription("updated", status));
      expect(await b.tier()).toBe("FREE");
    },
  );

  it("a deleted subscription falls back to FREE", async () => {
    const b = makeBilling();
    await b.send(subscription("updated", "active"));
    await b.send(subscription("deleted", "canceled"));
    expect(b.row()).toMatchObject({ plan: "FREE", status: "CANCELED" });
    expect(await b.tier()).toBe("FREE");
  });
});

describe("the late-event guard cannot be used to keep a plan", () => {
  it("applies an incomplete snapshot of a different subscription", async () => {
    // An active subscription sub_A, then a second checkout (sub_B) that is
    // never paid: the row now describes sub_B, which confers nothing.
    const b = makeBilling();
    await b.send(subscription("updated", "active", { id: "sub_A" }));
    expect(await b.tier()).toBe("GROWTH");

    await b.send(subscription("created", "incomplete", { id: "sub_B" }));
    expect(b.row()).toMatchObject({ stripeSubscriptionId: "sub_B", status: "INCOMPLETE" });
    expect(await b.tier()).toBe("FREE");
  });

  it("still applies a repeated incomplete snapshot while nothing has been paid", async () => {
    const b = makeBilling();
    await b.send(subscription("created", "incomplete"));
    await b.send(subscription("updated", "incomplete"));
    expect(b.row()!.status).toBe("INCOMPLETE");
    expect(await b.tier()).toBe("FREE");
  });
});

describe("plan limits and subscription status", () => {
  it.each([
    ["TRIALING", true],
    ["ACTIVE", true],
    ["PAST_DUE", true],
    ["INCOMPLETE", false],
    ["UNPAID", false],
    ["CANCELED", false],
  ] as const)("status %s entitled: %s", async (status, entitled) => {
    expect(isEntitledStatus(status)).toBe(entitled);
    const b = makeBilling({ plan: "GROWTH", planId: "plan_growth", status });
    expect(await b.tier()).toBe(entitled ? "GROWTH" : "FREE");
  });

  it("ignores a per-subscription monitor override unless the subscription is paid", async () => {
    const unpaid = makeBilling({ plan: "GROWTH", planId: "plan_growth", status: "UNPAID", monitorLimit: 5000 });
    expect((await unpaid.limits()).monitorLimit).toBe(10);

    const paid = makeBilling({ plan: "GROWTH", planId: "plan_growth", status: "ACTIVE", monitorLimit: 5000 });
    expect((await paid.limits()).monitorLimit).toBe(5000);
  });

  it("gives an organization with no subscription row the FREE limits", async () => {
    expect(await makeBilling().tier()).toBe("FREE");
  });
});

describe("events for an organization that no longer exists", () => {
  it("are acknowledged without recording or applying anything", async () => {
    const b = makeBilling(undefined, { organizationExists: false });
    const outcome = await b.send(subscription("updated", "active"));

    expect(outcome).toBe("ignored");
    expect(b.row()).toBeNull();
    expect(b.eventIds.size).toBe(0);
  });
});

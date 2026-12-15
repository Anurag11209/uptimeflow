import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  createBillingWebhookService,
  type StripeEventLike,
} from "../src/services/billing-webhook.service.js";

/**
 * Billing event ordering, against a real PostgreSQL.
 *
 * Plan limits follow the subscription's status, so the status a burst of
 * Stripe events leaves behind decides whether a paying customer has their
 * plan. Stripe delivers `customer.subscription.created` (incomplete) and
 * `customer.subscription.updated` (active) for one checkout concurrently and
 * in no fixed order. The service serializes an organization's events with a
 * row lock and refuses to let the late initial snapshot overwrite the newer
 * state. Both are things only the database can prove: an in-memory fake has no
 * concurrency, and cannot tell us the lock statement is valid SQL.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide.
const RUN = `dbtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

describeDb("billing webhook ordering (PostgreSQL)", () => {
  let prisma: PrismaClient;
  const orgIds: string[] = [];
  let seq = 0;

  beforeAll(() => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
  });

  afterAll(async () => {
    // Organization cascades to subscriptions and invoice_events.
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function newOrg(): Promise<string> {
    const id = `${RUN}_org${orgIds.length}`;
    orgIds.push(id);
    await prisma.organization.create({ data: { id, name: id, slug: id.replace(/_/g, "-") } });
    return id;
  }

  function subscription(
    organizationId: string,
    kind: "created" | "updated",
    status: string,
  ): StripeEventLike {
    return {
      id: `evt_${RUN}_${++seq}`,
      type: `customer.subscription.${kind}`,
      data: {
        object: {
          id: `sub_${organizationId}`,
          customer: `cus_${organizationId}`,
          status,
          metadata: { organizationId },
          items: { data: [{ price: { id: `price_${RUN}` }, quantity: 1 }] },
        },
      },
    };
  }

  const statusOf = async (organizationId: string) =>
    (await prisma.subscription.findUnique({ where: { organizationId } }))?.status;

  it("ends ACTIVE however the two events of a paid checkout interleave", async () => {
    const svc = createBillingWebhookService({ prisma });

    for (let round = 0; round < 24; round++) {
      const org = await newOrg();
      const created = subscription(org, "created", "incomplete");
      const updated = subscription(org, "updated", "active");
      const burst =
        round % 2 === 0
          ? [svc.handleEvent(created), svc.handleEvent(updated)]
          : [svc.handleEvent(updated), svc.handleEvent(created)];

      expect(await Promise.all(burst)).toEqual(["applied", "applied"]);
      expect(await statusOf(org), `round ${round}`).toBe("ACTIVE");
    }
  });

  it("keeps ACTIVE when the initial event is delivered afterwards", async () => {
    const svc = createBillingWebhookService({ prisma });
    const org = await newOrg();

    await svc.handleEvent(subscription(org, "updated", "active"));
    await svc.handleEvent(subscription(org, "created", "incomplete"));

    expect(await statusOf(org)).toBe("ACTIVE");
  });

  it("leaves an unpaid checkout INCOMPLETE when its first payment fails", async () => {
    const svc = createBillingWebhookService({ prisma });
    const org = await newOrg();

    await svc.handleEvent(subscription(org, "created", "incomplete"));
    const outcome = await svc.handleEvent({
      id: `evt_${RUN}_${++seq}`,
      type: "invoice.payment_failed",
      data: { object: { id: `in_${RUN}_${seq}`, customer: `cus_${org}`, amount_due: 9900, currency: "usd" } },
    });

    expect(outcome).toBe("applied");
    expect(await statusOf(org)).toBe("INCOMPLETE");
  });

  it("acknowledges an event for an organization that does not exist", async () => {
    const svc = createBillingWebhookService({ prisma });
    const event = subscription(`${RUN}_gone`, "updated", "active");

    expect(await svc.handleEvent(event)).toBe("ignored");
    expect(await prisma.invoiceEvent.count({ where: { stripeEventId: event.id } })).toBe(0);
  });
});

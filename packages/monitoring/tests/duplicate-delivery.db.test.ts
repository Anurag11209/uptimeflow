import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import { createAlertDispatcher, type AlertJobData } from "../src/index.js";
import { createIntegrationDispatcher } from "../src/integrations/dispatcher.js";
import type { IntegrationJobData } from "../src/integrations/queue.js";

/**
 * Duplicate suppression against a real PostgreSQL.
 *
 * Three things here are the database's behaviour, not this codebase's, and a
 * hand-rolled fake can only prove we *asked* for them:
 *
 *  - SUPPRESSED has to exist as a value of both status enums. That is a
 *    migration (`ALTER TYPE … ADD VALUE`), and a fake that accepts any string
 *    would pass against a database where the write is rejected.
 *  - `supersededByDeliveryId` has to exist as a column and round-trip.
 *  - `orderBy: { channelId: "asc" }` has to actually order, since that is what
 *    makes the winner between two channels deterministic.
 *
 * Requires DATABASE_URL and a migrated schema. CI provides both; locally,
 * `docker compose up -d postgres` and export DATABASE_URL. Skipped rather than
 * failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

const RUN = `dupdb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG_ID = `${RUN}_org`;

describeDb("duplicate delivery suppression (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let monitorId: string;
  let incidentId: string;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    await prisma.organization.create({
      data: { id: ORG_ID, name: ORG_ID, slug: ORG_ID.replace(/_/g, "-") },
    });
    const monitor = await prisma.monitor.create({
      data: { organizationId: ORG_ID, name: "Acme API", type: "HTTP", url: "https://acme.test/health" },
      select: { id: true },
    });
    monitorId = monitor.id;
    const incident = await prisma.incident.create({
      data: { organizationId: ORG_ID, monitorId, title: "Acme API is down", fingerprint: `${monitorId}:down` },
      select: { id: true },
    });
    incidentId = incident.id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: ORG_ID } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.notificationDelivery.deleteMany({ where: { organizationId: ORG_ID } });
    await prisma.integrationDelivery.deleteMany({ where: { organizationId: ORG_ID } });
    await prisma.monitorChannel.deleteMany({ where: { monitorId } });
    await prisma.alertChannel.deleteMany({ where: { organizationId: ORG_ID } });
    await prisma.webhookIntegration.deleteMany({ where: { organizationId: ORG_ID } });
  });

  /** An integration, optionally subscribed (enabled) and/or bound as a channel. */
  async function setup(opts: { enabled: boolean; bindChannel: boolean; endpoint?: string }) {
    const integration = await prisma.webhookIntegration.create({
      data: {
        organizationId: ORG_ID,
        name: `wh_${Math.random().toString(36).slice(2, 8)}`,
        endpoint: opts.endpoint ?? "https://receiver.test/hook",
        enabled: opts.enabled,
      },
      select: { id: true },
    });
    if (opts.bindChannel) {
      const channel = await prisma.alertChannel.create({
        data: {
          organizationId: ORG_ID,
          type: "WEBHOOK",
          name: "Pager channel",
          config: { integrationId: integration.id },
        },
        select: { id: true },
      });
      await prisma.monitorChannel.create({ data: { monitorId, channelId: channel.id } });
    }
    return integration.id;
  }

  function dispatchers() {
    const alertJobs: AlertJobData[] = [];
    const integrationJobs: IntegrationJobData[] = [];
    const alerts = createAlertDispatcher({
      prisma,
      queue: { add: async (_n, data) => void alertJobs.push(data) },
    });
    const fanOut = createIntegrationDispatcher({
      prisma,
      queue: { add: async (_n, data) => void integrationJobs.push(data) },
      webUrl: "https://app.test",
    });
    async function transition(kind: "opened" | "resolved") {
      const res = await alerts.dispatch({ incidentId, organizationId: ORG_ID, monitorId, kind });
      await fanOut.dispatchIncident({
        incidentId,
        organizationId: ORG_ID,
        monitorId,
        monitorName: "Acme API",
        kind,
        claimedIntegrations: res.claims,
      });
      return res;
    }
    return { alertJobs, integrationJobs, transition };
  }

  it("channel-only: one send", async () => {
    await setup({ enabled: false, bindChannel: true });
    const d = dispatchers();
    await d.transition("opened");
    expect(d.alertJobs).toHaveLength(1);
    expect(d.integrationJobs).toHaveLength(0);
  });

  it("subscription-only: one send", async () => {
    await setup({ enabled: true, bindChannel: false });
    const d = dispatchers();
    await d.transition("opened");
    expect(d.alertJobs).toHaveLength(0);
    expect(d.integrationJobs).toHaveLength(1);
  });

  it("overlap: one send, and Postgres stores SUPPRESSED with the pointer", async () => {
    const integrationId = await setup({ enabled: true, bindChannel: true });
    const d = dispatchers();
    await d.transition("opened");

    expect(d.alertJobs).toHaveLength(1);
    expect(d.integrationJobs).toHaveLength(0);

    // Read back from the database, not from the fake queue.
    const sent = await prisma.notificationDelivery.findFirstOrThrow({
      where: { organizationId: ORG_ID },
    });
    const suppressed = await prisma.integrationDelivery.findFirstOrThrow({
      where: { organizationId: ORG_ID, integrationId },
    });

    expect(sent.status).toBe("PENDING");
    expect(sent.supersededByDeliveryId).toBeNull();
    // The enum value and the column both have to exist for this to round-trip.
    expect(suppressed.status).toBe("SUPPRESSED");
    expect(suppressed.supersededByDeliveryId).toBe(sent.id);
    expect(suppressed.attempts).toBe(0);
    expect(suppressed.sentAt).toBeNull();
  });

  it("overlap: the recovery is not suppressed by the outage", async () => {
    await setup({ enabled: true, bindChannel: true });
    const d = dispatchers();
    await d.transition("opened");
    await d.transition("resolved");
    expect(d.alertJobs.map((j) => j.kind)).toEqual(["opened", "resolved"]);
    expect(d.integrationJobs).toHaveLength(0);
  });

  it("two integrations sharing one URL stay independent", async () => {
    const SHARED = "https://shared-gateway.test/hook";
    const bound = await setup({ enabled: true, bindChannel: true, endpoint: SHARED });
    const other = await setup({ enabled: true, bindChannel: false, endpoint: SHARED });
    const d = dispatchers();
    await d.transition("opened");

    // One send each: the channel covers `bound`, the subscription covers `other`.
    expect(d.alertJobs).toHaveLength(1);
    expect(d.integrationJobs).toHaveLength(1);
    expect(d.integrationJobs[0]!.integrationId).toBe(other);

    const rows = await prisma.integrationDelivery.findMany({
      where: { organizationId: ORG_ID },
      select: { integrationId: true, status: true },
    });
    expect(rows.find((r) => r.integrationId === bound)!.status).toBe("SUPPRESSED");
    expect(rows.find((r) => r.integrationId === other)!.status).toBe("PENDING");
  });

  it("two channels on one integration: Postgres orders the winner deterministically", async () => {
    const integration = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "shared", endpoint: "https://receiver.test/hook", enabled: false },
      select: { id: true },
    });
    const ids: string[] = [];
    for (const name of ["Channel one", "Channel two"]) {
      const ch = await prisma.alertChannel.create({
        data: {
          organizationId: ORG_ID,
          type: "WEBHOOK",
          name,
          config: { integrationId: integration.id },
        },
        select: { id: true },
      });
      ids.push(ch.id);
      await prisma.monitorChannel.create({ data: { monitorId, channelId: ch.id } });
    }
    const expectedWinner = [...ids].sort((a, b) => (a < b ? -1 : 1))[0]!;

    const d = dispatchers();
    await d.transition("opened");
    await d.transition("resolved");

    expect(d.alertJobs).toHaveLength(2);
    // Same channel both times, chosen by the database's ORDER BY.
    expect(d.alertJobs.map((j) => j.channelId)).toEqual([expectedWinner, expectedWinner]);

    const rows = await prisma.notificationDelivery.findMany({
      where: { organizationId: ORG_ID },
      select: { channelId: true, status: true },
    });
    expect(rows.filter((r) => r.status === "PENDING")).toHaveLength(2);
    expect(rows.filter((r) => r.status === "SUPPRESSED")).toHaveLength(2);
  });

  it("a disabled channel is not bound, so its integration's subscription still sends", async () => {
    const integrationId = await setup({ enabled: true, bindChannel: true });
    await prisma.alertChannel.updateMany({ where: { organizationId: ORG_ID }, data: { enabled: false } });

    const d = dispatchers();
    await d.transition("opened");
    // Nothing claimed, so the subscription must deliver — failing open is the
    // only safe direction when a route disappears.
    expect(d.alertJobs).toHaveLength(0);
    expect(d.integrationJobs).toHaveLength(1);
    expect(d.integrationJobs[0]!.integrationId).toBe(integrationId);
  });
});

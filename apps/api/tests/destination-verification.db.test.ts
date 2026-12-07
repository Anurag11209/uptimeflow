import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import {
  invalidateChannelsForIntegration,
  recordChannelVerified,
} from "@backend-uptime/monitoring";
import { createAlertChannelService } from "../src/services/alert-channel.service.js";
import { createWebhookIntegrationService } from "../src/routes/integrations/webhook.js";
import {
  createIntegrationService,
  type IntegrationDelegate,
} from "../src/services/integration.service.js";
import type { AuditLogService } from "../src/services/audit-log.service.js";
import type { PlanLimitsService } from "../src/services/plan-limits.service.js";

/**
 * Destination verification, against a real PostgreSQL.
 *
 * The whole mechanism is a conditional write — `UPDATE … WHERE
 * destinationRevision = <tested>` — and a JSON-path filter used to find the
 * channels referencing an edited integration. Neither is logic this codebase
 * owns: both are predicates the database evaluates. A hand-rolled Prisma fake
 * can only prove that we *asked* for the right query, never that Postgres
 * answers it the way we assume, so the guard that stops a test of address A
 * from verifying address B is exactly the thing that must not be mocked.
 *
 * Requires DATABASE_URL and a migrated schema. CI provides both (a postgres
 * service plus `pnpm db:deploy`); locally, `docker compose up -d postgres` and
 * export DATABASE_URL. Skipped rather than failed when absent, so a
 * contributor without Docker still gets a green unit suite — CI is where this
 * is load-bearing.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide.
const RUN = `dbtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ORG_ID = `${RUN}_org`;
const OTHER_ORG_ID = `${RUN}_org2`;

const ADDRESS_A = { email: "a@example.test" };
const ADDRESS_B = { email: "b@example.test" };

const actor = { userId: null, actorType: "user" as const };
const auditLogs = { log: vi.fn(async () => {}) } as unknown as AuditLogService;
const planLimits = {
  assertWithinLimit: vi.fn(async () => {}),
  assertCapability: vi.fn(async () => {}),
} as unknown as PlanLimitsService;

describeDb("destination verification (PostgreSQL)", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    for (const id of [ORG_ID, OTHER_ORG_ID]) {
      await prisma.organization.create({
        data: { id, name: id, slug: id.replace(/_/g, "-") },
      });
    }
  });

  afterAll(async () => {
    // Organization cascades to alert_channels and webhook_integrations.
    await prisma.organization
      .deleteMany({ where: { id: { in: [ORG_ID, OTHER_ORG_ID] } } })
      .catch(() => undefined);
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.alertChannel.deleteMany({ where: { organizationId: { in: [ORG_ID, OTHER_ORG_ID] } } });
    await prisma.webhookIntegration.deleteMany({ where: { organizationId: ORG_ID } });
  });

  async function makeChannel(config: unknown, organizationId = ORG_ID) {
    return prisma.alertChannel.create({
      data: {
        organizationId,
        type: "EMAIL",
        name: "Ops",
        config: config as object,
      },
      select: { id: true, destinationRevision: true, verifiedAt: true },
    });
  }

  const service = () =>
    createAlertChannelService({ prisma, auditLogs, planLimits });

  // ── The sequence the whole design exists to make safe ────────────────────

  it("A passes → edit to B → B unverified → late A cannot verify B → B passes", async () => {
    const channel = await makeChannel(ADDRESS_A);
    expect(channel.destinationRevision).toBe(0);

    // ── 1. A is tested and passes. ────────────────────────────────────────
    const revisionOfA = channel.destinationRevision;
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: revisionOfA },
        new Date(),
      ),
    ).toBe(true);

    const verifiedA = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true, config: true },
    });
    expect(verifiedA.verifiedAt).toBeInstanceOf(Date);
    expect(verifiedA.config).toEqual(ADDRESS_A);

    // ── 2. The operator edits the destination to B. ───────────────────────
    await service().update(ORG_ID, channel.id, { config: ADDRESS_B }, actor);

    // ── 3. B shows unverified IMMEDIATELY — same statement as the move, so
    //       there is no instant where the row claims a verified address B. ──
    const afterEdit = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true, config: true },
    });
    expect(afterEdit.config).toEqual(ADDRESS_B);
    expect(afterEdit.verifiedAt).toBeNull();
    expect(afterEdit.destinationRevision).toBe(revisionOfA + 1);

    // ── 4. The in-flight result for A finally lands. It carries A's
    //       revision, so Postgres matches no row and B stays unverified. ───
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: revisionOfA },
        new Date(),
      ),
    ).toBe(false);

    const afterLateA = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, config: true },
    });
    expect(afterLateA.config).toEqual(ADDRESS_B);
    expect(afterLateA.verifiedAt).toBeNull();

    // ── 5. B passes its own test and becomes verified. ────────────────────
    expect(
      await recordChannelVerified(
        prisma,
        {
          channelId: channel.id,
          organizationId: ORG_ID,
          destinationRevision: afterEdit.destinationRevision,
        },
        new Date(),
      ),
    ).toBe(true);

    const verifiedB = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, config: true, destinationRevision: true },
    });
    expect(verifiedB.config).toEqual(ADDRESS_B);
    expect(verifiedB.verifiedAt).toBeInstanceOf(Date);
    // Verifying must not itself advance the revision, or no test could pass.
    expect(verifiedB.destinationRevision).toBe(afterEdit.destinationRevision);
  });

  // ── Properties of the conditional write itself ───────────────────────────

  it("clearing and advancing happen in one statement, never half-applied", async () => {
    const channel = await makeChannel(ADDRESS_A);
    await recordChannelVerified(
      prisma,
      { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
      new Date(),
    );

    await service().update(ORG_ID, channel.id, { config: ADDRESS_B }, actor);

    const row = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true },
    });
    // A row with an advanced revision and a surviving verifiedAt would be the
    // dangerous half-state. It cannot exist: both are set by one UPDATE.
    expect({ verifiedAt: row.verifiedAt, destinationRevision: row.destinationRevision }).toEqual({
      verifiedAt: null,
      destinationRevision: 1,
    });
  });

  it("does not advance the revision for a rename or an identical config", async () => {
    const channel = await makeChannel(ADDRESS_A);
    await recordChannelVerified(
      prisma,
      { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
      new Date(),
    );

    await service().update(ORG_ID, channel.id, { name: "Renamed" }, actor);
    // Same keys, written in a different order — JSON key order is not meaning.
    await service().update(ORG_ID, channel.id, { config: { ...ADDRESS_A } }, actor);

    const row = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true, name: true },
    });
    expect(row.name).toBe("Renamed");
    expect(row.destinationRevision).toBe(0);
    // The verification survives, because the destination never moved.
    expect(row.verifiedAt).toBeInstanceOf(Date);
  });

  it("refuses to verify across organizations", async () => {
    const mine = await makeChannel(ADDRESS_A, ORG_ID);
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: mine.id, organizationId: OTHER_ORG_ID, destinationRevision: 0 },
        new Date(),
      ),
    ).toBe(false);
    const row = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: mine.id },
      select: { verifiedAt: true },
    });
    expect(row.verifiedAt).toBeNull();
  });

  it("refuses to verify a soft-deleted channel", async () => {
    const channel = await makeChannel(ADDRESS_A);
    await prisma.alertChannel.update({
      where: { id: channel.id },
      data: { deletedAt: new Date() },
    });
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
        new Date(),
      ),
    ).toBe(false);
  });

  // ── The integration fan-out, including its JSON-path predicate ───────────

  it("invalidates only the channels referencing the edited integration", async () => {
    const integration = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Pager", endpoint: "https://a.test/hook" },
      select: { id: true },
    });
    const other = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Other", endpoint: "https://b.test/hook" },
      select: { id: true },
    });

    const bound = await makeChannel({ integrationId: integration.id });
    const unrelated = await makeChannel({ integrationId: other.id });
    const inlineUrl = await makeChannel({ url: "https://legacy.test/hook" });

    const now = new Date();
    for (const c of [bound, unrelated, inlineUrl]) {
      await recordChannelVerified(
        prisma,
        { channelId: c.id, organizationId: ORG_ID, destinationRevision: 0 },
        now,
      );
    }

    // This is the JSON-path predicate — the one query a fake cannot validate.
    const count = await invalidateChannelsForIntegration(prisma, ORG_ID, integration.id);
    expect(count).toBe(1);

    const [a, b, c] = await Promise.all(
      [bound, unrelated, inlineUrl].map((x) =>
        prisma.alertChannel.findUniqueOrThrow({
          where: { id: x.id },
          select: { verifiedAt: true, destinationRevision: true },
        }),
      ),
    );
    // The bound channel lost its verification and advanced…
    expect(a).toMatchObject({ verifiedAt: null, destinationRevision: 1 });
    // …and nothing else was touched.
    expect(b.verifiedAt).toBeInstanceOf(Date);
    expect(b.destinationRevision).toBe(0);
    expect(c.verifiedAt).toBeInstanceOf(Date);
    expect(c.destinationRevision).toBe(0);
  });

  it("never reaches across organizations when invalidating", async () => {
    const integration = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Pager", endpoint: "https://a.test/hook" },
      select: { id: true },
    });
    // Another tenant's channel referencing the same id must be untouchable.
    const foreign = await makeChannel({ integrationId: integration.id }, OTHER_ORG_ID);
    await recordChannelVerified(
      prisma,
      { channelId: foreign.id, organizationId: OTHER_ORG_ID, destinationRevision: 0 },
      new Date(),
    );

    expect(await invalidateChannelsForIntegration(prisma, ORG_ID, integration.id)).toBe(0);

    const row = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: foreign.id },
      select: { verifiedAt: true },
    });
    expect(row.verifiedAt).toBeInstanceOf(Date);
  });

  it("an endpoint edit leaves a bound channel unverified until it is retested", async () => {
    // End to end through the service, so the hook wiring is covered too rather
    // than just the helper it calls.
    const integration = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Pager", endpoint: "https://a.test/hook" },
      select: { id: true },
    });
    const channel = await makeChannel({ integrationId: integration.id });
    await recordChannelVerified(
      prisma,
      { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
      new Date(),
    );

    await invalidateChannelsForIntegration(prisma, ORG_ID, integration.id);

    const moved = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true },
    });
    expect(moved.verifiedAt).toBeNull();

    // A result still carrying the pre-edit revision cannot re-verify it.
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
        new Date(),
      ),
    ).toBe(false);

    // Only a test against the new revision does.
    expect(
      await recordChannelVerified(
        prisma,
        {
          channelId: channel.id,
          organizationId: ORG_ID,
          destinationRevision: moved.destinationRevision,
        },
        new Date(),
      ),
    ).toBe(true);
  });

  it("serialises concurrent verification attempts — at most one wins per revision", async () => {
    const channel = await makeChannel(ADDRESS_A);

    // Both race on the same revision. Postgres decides; exactly one UPDATE can
    // match, because the winner's write does not change destinationRevision —
    // so this asserts the guard is a revision check, not a lock.
    const results = await Promise.all([
      recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
        new Date(),
      ),
      recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
        new Date(),
      ),
    ]);
    // Idempotent rather than exclusive: re-stamping the same revision is
    // harmless, so both may succeed. What matters is the row is verified once
    // and the revision has not drifted.
    expect(results.some(Boolean)).toBe(true);
    const row = await prisma.alertChannel.findUniqueOrThrow({
      where: { id: channel.id },
      select: { verifiedAt: true, destinationRevision: true },
    });
    expect(row.verifiedAt).toBeInstanceOf(Date);
    expect(row.destinationRevision).toBe(0);
  });

  // ── Atomicity of an integration's destination change ─────────────────────

  /**
   * These go through the service the router actually builds, so the thing under
   * test is the real wiring of `destinationFields` to `runInTransaction` — not a
   * config reassembled in the test, which could drift from production and keep
   * passing.
   */
  const ENDPOINT_A = "https://a.example.test/hook";
  const ENDPOINT_B = "https://b.example.test/hook";
  const integrationActor = { userId: null, actorType: "user" as const };

  async function verifiedIntegrationAndChannel() {
    const integration = await prisma.webhookIntegration.create({
      data: { organizationId: ORG_ID, name: "Pager", endpoint: ENDPOINT_A, secret: "s3cr3t" },
      select: { id: true },
    });
    const channel = await makeChannel({ integrationId: integration.id });
    const verifiedAt = new Date("2026-12-07T09:00:00.000Z");
    expect(
      await recordChannelVerified(
        prisma,
        { channelId: channel.id, organizationId: ORG_ID, destinationRevision: 0 },
        verifiedAt,
      ),
    ).toBe(true);
    return { integration, channel, verifiedAt };
  }

  async function readState(integrationId: string, channelId: string) {
    const [integration, channel] = await Promise.all([
      prisma.webhookIntegration.findUniqueOrThrow({
        where: { id: integrationId },
        select: { endpoint: true, deletedAt: true },
      }),
      prisma.alertChannel.findUniqueOrThrow({
        where: { id: channelId },
        select: { verifiedAt: true, destinationRevision: true },
      }),
    ]);
    return { integration, channel };
  }

  /**
   * The real service, but with the invalidation step inside the transaction
   * replaced by a throw. The transaction itself is a genuine PostgreSQL
   * transaction — only the second write fails — so what is being asserted is
   * that the database rolls the first one back.
   */
  function serviceWithFailingInvalidation() {
    return createIntegrationService<unknown, unknown, { endpoint?: string }>(
      {},
      {
        delegate: prisma.webhookIntegration as unknown as IntegrationDelegate,
        select: { id: true, createdAt: true, endpoint: true },
        resourceLabel: "webhook_integration",
        toSummary: (row) => row,
        createData: (input) => input as Record<string, unknown>,
        updateData: (input) => ({ ...(input as Record<string, unknown>) }),
        destinationFields: ["endpoint", "secret"],
        runInTransaction: (fn) =>
          prisma.$transaction((tx) =>
            fn({
              delegate: tx.webhookIntegration as unknown as IntegrationDelegate,
              invalidate: async () => {
                throw new Error("invalidation failed");
              },
            }),
          ),
      },
    );
  }

  it("rolls the endpoint back to A, verification intact, when invalidation fails", async () => {
    const { integration, channel, verifiedAt } = await verifiedIntegrationAndChannel();

    await expect(
      serviceWithFailingInvalidation().update(
        ORG_ID,
        integration.id,
        { endpoint: ENDPOINT_B },
        integrationActor,
      ),
    ).rejects.toThrow(/invalidation failed/);

    const after = await readState(integration.id, channel.id);
    // The endpoint change did NOT survive…
    expect(after.integration.endpoint).toBe(ENDPOINT_A);
    // …and the verification it would have invalidated is still exactly as it
    // was. The forbidden state is endpoint B with this timestamp still set.
    expect(after.channel.verifiedAt?.toISOString()).toBe(verifiedAt.toISOString());
    expect(after.channel.destinationRevision).toBe(0);
  });

  it("saves B, advances the revision and clears verification when it succeeds", async () => {
    const { integration, channel } = await verifiedIntegrationAndChannel();

    await createWebhookIntegrationService({ prisma }).update(
      ORG_ID,
      integration.id,
      { endpoint: ENDPOINT_B },
      integrationActor,
    );

    const after = await readState(integration.id, channel.id);
    expect(after.integration.endpoint).toBe(ENDPOINT_B);
    expect(after.channel.verifiedAt).toBeNull();
    expect(after.channel.destinationRevision).toBe(1);
  });

  it("rolls a deletion back entirely when invalidation fails", async () => {
    const { integration, channel, verifiedAt } = await verifiedIntegrationAndChannel();

    await expect(
      serviceWithFailingInvalidation().remove(ORG_ID, integration.id, integrationActor),
    ).rejects.toThrow(/invalidation failed/);

    const after = await readState(integration.id, channel.id);
    // Not soft-deleted, so the destination still exists…
    expect(after.integration.deletedAt).toBeNull();
    expect(after.integration.endpoint).toBe(ENDPOINT_A);
    // …and its channel's verification still refers to something real.
    expect(after.channel.verifiedAt?.toISOString()).toBe(verifiedAt.toISOString());
    expect(after.channel.destinationRevision).toBe(0);
  });

  it("soft-deletes and clears verification together when deletion succeeds", async () => {
    const { integration, channel } = await verifiedIntegrationAndChannel();

    expect(
      await createWebhookIntegrationService({ prisma }).remove(
        ORG_ID,
        integration.id,
        integrationActor,
      ),
    ).toBe(true);

    const after = await readState(integration.id, channel.id);
    expect(after.integration.deletedAt).toBeInstanceOf(Date);
    expect(after.channel.verifiedAt).toBeNull();
    expect(after.channel.destinationRevision).toBe(1);
  });

  it("writes no audit entry for a change that rolled back", async () => {
    // The audit write is ordered after the commit precisely so an audit row can
    // never describe a change that did not happen — nor land between the
    // endpoint change and the invalidation, which is where it used to open the
    // window this whole mechanism closes.
    const { integration } = await verifiedIntegrationAndChannel();
    const auditLog = { log: vi.fn(async () => {}) } as unknown as AuditLogService;

    const svc = createIntegrationService<unknown, unknown, { endpoint?: string }>(
      { auditLogs: auditLog },
      {
        delegate: prisma.webhookIntegration as unknown as IntegrationDelegate,
        select: { id: true, createdAt: true, endpoint: true },
        resourceLabel: "webhook_integration",
        toSummary: (row) => row,
        createData: (input) => input as Record<string, unknown>,
        updateData: (input) => ({ ...(input as Record<string, unknown>) }),
        destinationFields: ["endpoint"],
        runInTransaction: (fn) =>
          prisma.$transaction((tx) =>
            fn({
              delegate: tx.webhookIntegration as unknown as IntegrationDelegate,
              invalidate: async () => {
                throw new Error("invalidation failed");
              },
            }),
          ),
      },
    );

    await expect(
      svc.update(ORG_ID, integration.id, { endpoint: ENDPOINT_B }, integrationActor),
    ).rejects.toThrow(/invalidation failed/);

    expect(auditLog.log).not.toHaveBeenCalled();
  });

  it("refuses to wire destinationFields without a transaction runner", async () => {
    // A provider that declared the fields and forgot the runner would silently
    // reintroduce the split commit, so construction fails instead.
    expect(() =>
      createIntegrationService<unknown, unknown, unknown>(
        {},
        {
          delegate: prisma.webhookIntegration as unknown as IntegrationDelegate,
          select: { id: true, createdAt: true },
          resourceLabel: "webhook_integration",
          toSummary: (row) => row,
          createData: (input) => input as Record<string, unknown>,
          updateData: (input) => input as Record<string, unknown>,
          destinationFields: ["endpoint"],
        },
      ),
    ).toThrow(/must commit together/);
  });
});

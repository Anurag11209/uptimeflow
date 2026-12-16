import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrisma, type PrismaClient } from "@backend-uptime/db";
import type { PlanLimitsService } from "../src/services/plan-limits.service.js";
import {
  createStatusPageService,
  type StatusActor,
  type StatusPageService,
} from "../src/services/status-page.service.js";

/**
 * Status pages and another organization's monitor, against a real PostgreSQL.
 *
 * `status-page-monitor-ownership.test.ts` covers the rules with an in-memory
 * stand-in. This runs the same service against the real schema, because the
 * read-side guarantee lives in the queries themselves: a component row that
 * already points at another organization's monitor (written before the write
 * check existed) must not surface that monitor's health or uptime.
 *
 * Requires DATABASE_URL and a migrated schema (CI provides both). Skipped
 * rather than failed when absent.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

// Unique per run so concurrent runs and leftovers cannot collide.
const RUN = `dbtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const ACME = `${RUN}_acme`;
const GLOBEX = `${RUN}_globex`;
const SLUG = `${RUN}-acme`.replace(/_/g, "-");

const actor: StatusActor = { userId: null, actorType: "api_key" };
const planLimits = { assertWithinLimit: async () => undefined } as unknown as PlanLimitsService;

describeDb("status pages never publish another organization's monitor (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let svc: StatusPageService;
  let ownMonitorId: string;
  let foreignMonitorId: string;
  let pageId: string;

  beforeAll(async () => {
    prisma = createPrisma({ databaseUrl: DATABASE_URL! });
    svc = createStatusPageService({ prisma, planLimits });

    for (const id of [ACME, GLOBEX]) {
      await prisma.organization.create({ data: { id, name: id, slug: id.replace(/_/g, "-") } });
    }
    const today = new Date();
    const monitor = async (organizationId: string, health: "UP" | "DOWN", upChecks: number) => {
      const row = await prisma.monitor.create({
        data: { organizationId, name: `${organizationId} api`, type: "HTTP", health },
        select: { id: true },
      });
      await prisma.monitorDailyStat.create({
        data: {
          organizationId,
          monitorId: row.id,
          day: today,
          upChecks,
          totalChecks: 100,
          uptimePct: upChecks,
        },
      });
      return row.id;
    };
    ownMonitorId = await monitor(ACME, "UP", 100);
    foreignMonitorId = await monitor(GLOBEX, "DOWN", 25);

    pageId = (await svc.create(ACME, { name: "Acme status", slug: SLUG }, actor)).id;
  });

  afterAll(async () => {
    // Organization cascades to monitors, stats, status pages and components.
    await prisma.organization
      .deleteMany({ where: { id: { in: [ACME, GLOBEX] } } })
      .catch(() => undefined);
    await prisma.$disconnect();
  });

  it("refuses to link a component to the other organization's monitor", async () => {
    await expect(
      svc.createComponent(ACME, pageId, { name: "API", monitorId: foreignMonitorId }, actor),
    ).rejects.toMatchObject({ code: "validation_failed" });

    expect(await prisma.statusPageComponent.count({ where: { statusPageId: pageId } })).toBe(0);
  });

  it("links the organization's own monitor and publishes its health and uptime", async () => {
    const component = await svc.createComponent(ACME, pageId, { name: "API", monitorId: ownMonitorId }, actor);

    const page = await svc.getPublicPage(SLUG);
    const history = await svc.getHistory(SLUG, 7);

    expect(page!.components.map((c) => c.status)).toEqual(["OPERATIONAL"]);
    expect(history!.components.find((c) => c.id === component!.id)!.uptimePct).toBe(100);
  });

  it("ignores a stored link to the other organization's monitor", async () => {
    // Written straight to the table, as a row from before the check would be.
    const legacy = await prisma.statusPageComponent.create({
      data: { statusPageId: pageId, name: "Legacy", monitorId: foreignMonitorId, position: 99 },
      select: { id: true },
    });

    const page = await svc.getPublicPage(SLUG);
    const history = await svc.getHistory(SLUG, 7);
    const list = await svc.list(ACME, { limit: 20 });

    // GLOBEX's monitor is DOWN with 25% uptime; none of that may appear.
    expect(page!.components.find((c) => c.id === legacy.id)!.status).toBe("OPERATIONAL");
    expect(page!.overallStatus).toBe("OPERATIONAL");
    expect(history!.components.find((c) => c.id === legacy.id)!.uptimePct).toBeNull();
    expect(history!.overallUptimePct).toBe(100);
    expect(list.items.find((p) => p.id === pageId)!.overallStatus).toBe("OPERATIONAL");
  });
});

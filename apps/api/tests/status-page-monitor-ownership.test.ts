import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import { AppError } from "@backend-uptime/shared";
import type { PlanLimitsService } from "../src/services/plan-limits.service.js";
import {
  createStatusPageService,
  type StatusActor,
  type StatusPageService,
} from "../src/services/status-page.service.js";

/**
 * Regression: a status-page component could be linked to ANY monitor id. The
 * page was checked against the caller's organization; the monitor was not.
 * The public page then showed that monitor's live health and daily uptime, so
 * anyone able to edit a status page in their own organization could publish
 * the state of a monitor belonging to another one.
 *
 * Two organizations share one in-memory database here. ACME edits its own
 * status page; the monitor it tries to use belongs to GLOBEX.
 */

const ACME = "org_acme";
const GLOBEX = "org_globex";
const actor: StatusActor = { userId: "user_1", actorType: "user" };

interface MonitorRow {
  id: string;
  organizationId: string;
  health: string;
  deletedAt: Date | null;
}
interface ComponentRow {
  id: string;
  statusPageId: string;
  monitorId: string | null;
  name: string;
  description: string | null;
  groupName: string | null;
  status: string;
  showUptime: boolean;
  position: number;
  createdAt: Date;
  updatedAt: Date;
}
interface PageRow {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  description: string | null;
  customDomain: string | null;
  visibility: string;
  branding: unknown;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
interface StatRow {
  monitorId: string;
  organizationId: string;
  day: Date;
  upChecks: number;
  totalChecks: number;
}

function makeDb() {
  const monitors: MonitorRow[] = [];
  const pages: PageRow[] = [];
  const components: ComponentRow[] = [];
  const stats: StatRow[] = [];
  const now = () => new Date();

  const withMonitor = (c: ComponentRow) => ({
    ...c,
    monitor: monitors.find((m) => m.id === c.monitorId) ?? null,
  });
  const withComponents = (p: PageRow) => ({
    ...p,
    components: components
      .filter((c) => c.statusPageId === p.id)
      .sort((a, b) => a.position - b.position)
      .map(withMonitor),
    incidents: [],
  });
  const newComponent = (statusPageId: string, data: Record<string, unknown>): ComponentRow => ({
    id: randomUUID(),
    statusPageId,
    monitorId: (data.monitorId as string | null | undefined) ?? null,
    name: data.name as string,
    description: (data.description as string | null | undefined) ?? null,
    groupName: (data.groupName as string | null | undefined) ?? null,
    status: (data.status as string | undefined) ?? "OPERATIONAL",
    showUptime: (data.showUptime as boolean | undefined) ?? true,
    position: (data.position as number | undefined) ?? 0,
    createdAt: now(),
    updatedAt: now(),
  });

  type Where = Record<string, unknown>;

  const prisma = {
    monitor: {
      count: async ({ where }: { where: Where }) => {
        const ids = (where.id as { in: string[] }).in;
        return monitors.filter(
          (m) =>
            ids.includes(m.id) &&
            (where.organizationId === undefined || m.organizationId === where.organizationId) &&
            (where.deletedAt !== null || m.deletedAt === null),
        ).length;
      },
    },
    statusPage: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const page: PageRow = {
          id: randomUUID(),
          organizationId: data.organizationId as string,
          name: data.name as string,
          slug: data.slug as string,
          description: (data.description as string | null) ?? null,
          customDomain: (data.customDomain as string | null) ?? null,
          visibility: data.visibility as string,
          branding: data.branding ?? null,
          deletedAt: null,
          createdAt: now(),
          updatedAt: now(),
        };
        pages.push(page);
        const nested = (data.components as { create: Record<string, unknown>[] } | undefined)?.create;
        for (const c of nested ?? []) components.push(newComponent(page.id, c));
        return page;
      },
      findFirst: async ({ where }: { where: Where }) => {
        const page = pages.find(
          (p) =>
            p.deletedAt === null &&
            (where.id === undefined || p.id === where.id) &&
            (where.slug === undefined || p.slug === where.slug) &&
            (where.organizationId === undefined || p.organizationId === where.organizationId),
        );
        return page ? withComponents(page) : null;
      },
      findMany: async ({ where }: { where: { AND: Where[] } }) => {
        const organizationId = where.AND[0]!.organizationId;
        return pages.filter((p) => p.organizationId === organizationId).map(withComponents);
      },
    },
    statusPageSubscriber: { groupBy: async () => [] },
    statusPageComponent: {
      aggregate: async () => ({ _max: { position: null } }),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = newComponent(data.statusPageId as string, data);
        components.push(row);
        return row;
      },
      findFirst: async ({ where }: { where: Where }) => {
        const scope = where.statusPage as { organizationId: string };
        return (
          components.find(
            (c) =>
              c.id === where.id &&
              c.statusPageId === where.statusPageId &&
              pages.some((p) => p.id === c.statusPageId && p.organizationId === scope.organizationId),
          ) ?? null
        );
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = components.find((c) => c.id === where.id)!;
        const link = data.monitor as { connect?: { id: string }; disconnect?: boolean } | undefined;
        if (link?.connect) row.monitorId = link.connect.id;
        if (link?.disconnect) row.monitorId = null;
        if (typeof data.name === "string") row.name = data.name;
        return row;
      },
    },
    monitorDailyStat: {
      findMany: async ({ where }: { where: Where }) => {
        const ids = (where.monitorId as { in: string[] }).in;
        return stats.filter(
          (s) =>
            ids.includes(s.monitorId) &&
            (where.organizationId === undefined || s.organizationId === where.organizationId),
        );
      },
    },
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    components,
    pages,
    addMonitor(organizationId: string, health = "UP", deletedAt: Date | null = null) {
      const row: MonitorRow = { id: randomUUID(), organizationId, health, deletedAt };
      monitors.push(row);
      // A perfect day for ACME's monitors, a bad one for anything else, so the
      // two cannot be mistaken for each other in the history.
      stats.push({
        monitorId: row.id,
        organizationId,
        day: new Date(),
        upChecks: organizationId === ACME ? 100 : 25,
        totalChecks: 100,
      });
      return row;
    },
    /** A link as it could already be stored: written before the check existed. */
    addLegacyComponent(statusPageId: string, monitorId: string) {
      const row = newComponent(statusPageId, { name: "Legacy", monitorId });
      components.push(row);
      return row;
    },
  };
}

const planLimits = { assertWithinLimit: async () => undefined } as unknown as PlanLimitsService;

let db: ReturnType<typeof makeDb>;
let svc: StatusPageService;
let own: MonitorRow;
let foreign: MonitorRow;

beforeEach(() => {
  db = makeDb();
  svc = createStatusPageService({ prisma: db.prisma, planLimits });
  own = db.addMonitor(ACME, "UP");
  foreign = db.addMonitor(GLOBEX, "DOWN");
});

const newPage = (components?: { displayName: string; monitorId?: string | null }[]) =>
  svc.create(ACME, { name: "Acme status", slug: "acme", components }, actor);

/** The rejection every refused monitor id gets, whatever the reason. */
async function expectRefused(action: Promise<unknown>): Promise<string> {
  const error = await action.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe("validation_failed");
  expect((error as AppError).status).toBe(400);
  return (error as AppError).message;
}

describe("linking a component to a monitor", () => {
  it("refuses another organization's monitor when creating a page", async () => {
    await expectRefused(newPage([{ displayName: "API", monitorId: foreign.id }]));

    expect(db.pages).toHaveLength(0);
    expect(db.components).toHaveLength(0);
  });

  it("refuses the whole page when only one of several monitors is foreign", async () => {
    await expectRefused(
      newPage([
        { displayName: "Ours", monitorId: own.id },
        { displayName: "Theirs", monitorId: foreign.id },
      ]),
    );

    expect(db.pages).toHaveLength(0);
  });

  it("refuses another organization's monitor when adding a component", async () => {
    const page = await newPage();

    await expectRefused(svc.createComponent(ACME, page.id, { name: "API", monitorId: foreign.id }, actor));

    expect(db.components).toHaveLength(0);
  });

  it("refuses another organization's monitor when re-pointing a component", async () => {
    const page = await newPage();
    const component = await svc.createComponent(ACME, page.id, { name: "API", monitorId: own.id }, actor);

    await expectRefused(
      svc.updateComponent(ACME, page.id, component!.id, { monitorId: foreign.id }, actor),
    );

    expect(db.components[0]!.monitorId).toBe(own.id);
  });

  it("answers the same for a foreign monitor and one that does not exist", async () => {
    const page = await newPage();

    const foreignMessage = await expectRefused(
      svc.createComponent(ACME, page.id, { name: "API", monitorId: foreign.id }, actor),
    );
    const missingMessage = await expectRefused(
      svc.createComponent(ACME, page.id, { name: "API", monitorId: randomUUID() }, actor),
    );

    expect(foreignMessage).toBe(missingMessage);
  });

  it("refuses a monitor of this organization that has been deleted", async () => {
    const page = await newPage();
    const deleted = db.addMonitor(ACME, "UP", new Date());

    await expectRefused(svc.createComponent(ACME, page.id, { name: "API", monitorId: deleted.id }, actor));
  });

  it("accepts this organization's own monitor, and no monitor at all", async () => {
    const page = await newPage([{ displayName: "API", monitorId: own.id }]);

    const linked = await svc.createComponent(ACME, page.id, { name: "Web", monitorId: own.id }, actor);
    const manual = await svc.createComponent(ACME, page.id, { name: "Docs" }, actor);
    const unlinked = await svc.updateComponent(ACME, page.id, linked!.id, { monitorId: null }, actor);
    const renamed = await svc.updateComponent(ACME, page.id, manual!.id, { name: "Guides" }, actor);

    expect(linked!.monitorId).toBe(own.id);
    expect(manual!.monitorId).toBeNull();
    expect(unlinked!.monitorId).toBeNull();
    expect(renamed!.name).toBe("Guides");
  });
});

describe("a link to another organization's monitor that is already stored", () => {
  // Rows written before the check existed cannot be assumed away, so the
  // public read side must not trust the link either.
  async function pageWithLegacyLink() {
    const page = await newPage();
    db.addLegacyComponent(page.id, foreign.id);
    return page;
  }

  it("does not publish that monitor's health", async () => {
    await pageWithLegacyLink();

    const page = await svc.getPublicPage("acme");

    // GLOBEX's monitor is DOWN; the component keeps its own stored status.
    expect(page!.components.map((c) => c.status)).toEqual(["OPERATIONAL"]);
    expect(page!.overallStatus).toBe("OPERATIONAL");
  });

  it("does not publish that monitor's uptime history", async () => {
    await pageWithLegacyLink();

    const history = await svc.getHistory("acme", 7);

    expect(history!.components).toHaveLength(1);
    expect(history!.components[0]!.uptimePct).toBeNull();
    expect(history!.components[0]!.days.every((d) => d.uptimePct === null)).toBe(true);
    expect(history!.overallUptimePct).toBeNull();
  });

  it("does not colour the page's status in the dashboard list", async () => {
    await pageWithLegacyLink();

    const list = await svc.list(ACME, { limit: 20 });

    expect(list.items.map((p) => p.overallStatus)).toEqual(["OPERATIONAL"]);
  });

  it("does not leak the organization id used for the check", async () => {
    await pageWithLegacyLink();

    expect(JSON.stringify(await svc.getPublicPage("acme"))).not.toContain(ACME);
    expect(JSON.stringify(await svc.getHistory("acme", 7))).not.toContain(ACME);
  });
});

describe("a link to the organization's own monitor", () => {
  it("still drives the public status and uptime", async () => {
    const down = db.addMonitor(ACME, "DOWN");
    await newPage([{ displayName: "API", monitorId: down.id }]);

    const page = await svc.getPublicPage("acme");
    const history = await svc.getHistory("acme", 7);
    const list = await svc.list(ACME, { limit: 20 });

    expect(page!.components.map((c) => c.status)).toEqual(["MAJOR_OUTAGE"]);
    expect(history!.components[0]!.uptimePct).toBe(100);
    expect(list.items[0]!.overallStatus).toBe("MAJOR_OUTAGE");
  });
});

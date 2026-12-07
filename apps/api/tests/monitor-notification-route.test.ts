import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import { createMonitorService } from "../src/services/monitor.service.js";
import type { AuditLogService } from "../src/services/audit-log.service.js";
import type { PlanLimitsService } from "../src/services/plan-limits.service.js";

/**
 * Whether a monitor would actually reach a human.
 *
 * The dispatcher fans out over bindings whose channel is `enabled` and not
 * soft-deleted (alerting/dispatcher.ts), and the escalation engine needs a live
 * policy with at least one target. The badge has to agree with both, or it
 * would claim coverage the delivery path does not honour — which is the failure
 * this whole signal exists to prevent.
 */

const fakeAuditLogs = { log: vi.fn(async () => {}) } as unknown as AuditLogService;
const fakeLimits = {
  assertWithinLimit: vi.fn(async () => {}),
  assertCapability: vi.fn(async () => {}),
} as unknown as PlanLimitsService;

type Binding = { channelId: string; channel: { enabled: boolean; deletedAt: Date | null } };
type Policy = { deletedAt: Date | null; steps: { targets: { id: string }[] }[] } | null;

function monitorRow(opts: { channels?: Binding[]; policy?: Policy } = {}) {
  return {
    id: "mon_1",
    name: "Acme API",
    type: "HTTP",
    state: "ACTIVE",
    health: "UP",
    url: "https://api.acme.test",
    host: null,
    port: null,
    intervalSeconds: 60,
    groupId: null,
    group: null,
    lastCheckedAt: null,
    lastResponseMs: null,
    lastStatusCode: null,
    lastError: null,
    escalationPolicyId: opts.policy ? "pol_1" : null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    checkResults: [],
    channels: opts.channels ?? [],
    escalationPolicy: opts.policy ?? null,
  };
}

function serviceFor(rows: unknown[]) {
  const prisma = {
    monitor: { findMany: async () => rows },
  } as unknown as PrismaClient;
  return createMonitorService({ prisma, auditLogs: fakeAuditLogs, planLimits: fakeLimits });
}

async function routeFor(opts: { channels?: Binding[]; policy?: Policy } = {}) {
  const page = await serviceFor([monitorRow(opts)]).list("org_1", { limit: 20 });
  return page.items[0]!.notificationRoute;
}

const live = { enabled: true, deletedAt: null };

describe("a monitor with no alert destination", () => {
  it("reports no active route — this is the new-monitor default", async () => {
    // The pre-existing default: channelIds is optional on create and the web
    // form defaults it to [], so this is what a monitor created without
    // choosing a destination looks like.
    expect(await routeFor()).toEqual({
      activeChannelCount: 0,
      hasEscalationRoute: false,
      active: false,
    });
  });
});

describe("bound channels", () => {
  it("counts an enabled, non-deleted channel as coverage", async () => {
    expect(await routeFor({ channels: [{ channelId: "ch_1", channel: live }] })).toMatchObject({
      activeChannelCount: 1,
      active: true,
    });
  });

  it("does not count a disabled channel", async () => {
    // The dispatcher filters on enabled, so a disabled channel reaches nobody.
    expect(
      await routeFor({
        channels: [{ channelId: "ch_1", channel: { enabled: false, deletedAt: null } }],
      }),
    ).toMatchObject({ activeChannelCount: 0, active: false });
  });

  it("does not count a soft-deleted channel", async () => {
    expect(
      await routeFor({
        channels: [{ channelId: "ch_1", channel: { enabled: true, deletedAt: new Date() } }],
      }),
    ).toMatchObject({ activeChannelCount: 0, active: false });
  });

  it("counts only the live ones when bindings are mixed", async () => {
    expect(
      await routeFor({
        channels: [
          { channelId: "ch_1", channel: live },
          { channelId: "ch_2", channel: { enabled: false, deletedAt: null } },
          { channelId: "ch_3", channel: live },
        ],
      }),
    ).toMatchObject({ activeChannelCount: 2, active: true });
  });
});

describe("escalation policies", () => {
  it("treats a live policy with a target as coverage even with no bound channel", async () => {
    expect(
      await routeFor({ policy: { deletedAt: null, steps: [{ targets: [{ id: "t_1" }] }] } }),
    ).toEqual({ activeChannelCount: 0, hasEscalationRoute: true, active: true });
  });

  it("does not treat an empty policy as coverage", async () => {
    expect(await routeFor({ policy: { deletedAt: null, steps: [] } })).toMatchObject({
      hasEscalationRoute: false,
      active: false,
    });
  });

  it("does not treat a policy whose steps have no targets as coverage", async () => {
    // A step with nobody to page is the subtle version of "notifications off".
    expect(
      await routeFor({ policy: { deletedAt: null, steps: [{ targets: [] }, { targets: [] }] } }),
    ).toMatchObject({ hasEscalationRoute: false, active: false });
  });

  it("does not treat a soft-deleted policy as coverage", async () => {
    expect(
      await routeFor({
        policy: { deletedAt: new Date(), steps: [{ targets: [{ id: "t_1" }] }] },
      }),
    ).toMatchObject({ hasEscalationRoute: false, active: false });
  });

  it("is satisfied by either route", async () => {
    expect(
      await routeFor({
        channels: [{ channelId: "ch_1", channel: live }],
        policy: { deletedAt: null, steps: [{ targets: [{ id: "t_1" }] }] },
      }),
    ).toEqual({ activeChannelCount: 1, hasEscalationRoute: true, active: true });
  });
});

describe("monitor detail", () => {
  it("exposes the route alongside the full binding list", async () => {
    const prisma = {
      monitor: {
        findFirst: async () => ({
          ...monitorRow({
            channels: [
              { channelId: "ch_1", channel: live },
              { channelId: "ch_2", channel: { enabled: false, deletedAt: null } },
            ],
          }),
          httpMethod: "GET",
          requestHeaders: null,
          requestBody: null,
          expectedStatus: 200,
          keyword: null,
          keywordInverted: false,
          followRedirects: true,
          verifySsl: true,
          timeoutSeconds: 30,
          retries: 2,
          regions: [],
          failureThreshold: 1,
          successThreshold: 1,
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          assertions: [],
        }),
      },
    } as unknown as PrismaClient;

    const detail = await createMonitorService({
      prisma,
      auditLogs: fakeAuditLogs,
      planLimits: fakeLimits,
    }).get("org_1", "mon_1");

    // boundChannelIds stays complete so the edit form shows the disabled one
    // as selected; only the route count treats it as not covering.
    expect(detail!.boundChannelIds).toEqual(["ch_1", "ch_2"]);
    expect(detail!.notificationRoute).toMatchObject({ activeChannelCount: 1, active: true });
  });
});

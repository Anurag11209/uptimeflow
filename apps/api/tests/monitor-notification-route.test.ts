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

type Binding = {
  channelId: string;
  channel: {
    enabled: boolean;
    deletedAt: Date | null;
    /** Omitted by the older cases on purpose: models a narrower select. */
    type?: string;
    config?: unknown;
  };
};
type Policy = { deletedAt: Date | null; steps: { targets: { id: string }[] }[] } | null;

/** An integration row as the database would hold it. */
interface IntegrationFixture {
  id: string;
  type: "WEBHOOK" | "SLACK" | "DISCORD" | "TELEGRAM" | "MICROSOFT_TEAMS";
  organizationId?: string;
  enabled?: boolean;
  deletedAt?: Date | null;
}

const DELEGATE_BY_TYPE = {
  WEBHOOK: "webhookIntegration",
  SLACK: "slackIntegration",
  DISCORD: "discordIntegration",
  TELEGRAM: "telegramIntegration",
  MICROSOFT_TEAMS: "msTeamsIntegration",
} as const;

/**
 * Integration delegates that apply the SAME predicate the service's query
 * does — organization scope, `enabled: true`, `deletedAt: null`, `id IN (…)`.
 *
 * Modelled rather than stubbed so "disabled", "soft-deleted", "another org's"
 * and "simply absent" all fall out of one mechanism. A fake that just returned
 * a declared list of live ids would prove the service asked for something, not
 * that this predicate produces these answers.
 */
function integrationDelegates(fixtures: IntegrationFixture[]) {
  const calls: Array<{ delegate: string; ids: string[]; where: Record<string, unknown> }> = [];
  const delegates: Record<string, { findMany: (args: any) => Promise<{ id: string }[]> }> = {};

  for (const [type, name] of Object.entries(DELEGATE_BY_TYPE)) {
    delegates[name] = {
      findMany: async (args: any) => {
        const where = args.where as {
          organizationId: string;
          id: { in: string[] };
          enabled: boolean;
          deletedAt: null;
        };
        calls.push({ delegate: name, ids: [...where.id.in], where });
        return fixtures
          .filter(
            (f) =>
              f.type === type &&
              (f.organizationId ?? "org_1") === where.organizationId &&
              where.id.in.includes(f.id) &&
              (f.enabled ?? true) === true &&
              (f.deletedAt ?? null) === null,
          )
          .map((f) => ({ id: f.id }));
      },
    };
  }
  return { delegates, calls };
}

const WEBHOOK_ID = "018f5a2c-0000-7000-8000-00000000000a";
const OTHER_WEBHOOK_ID = "018f5a2c-0000-7000-8000-00000000000b";

/** A channel that delivers through an integration. */
const viaIntegration = (
  integrationId: string,
  type: IntegrationFixture["type"] = "WEBHOOK",
  channelId = "ch_int",
): Binding => ({
  channelId,
  channel: { enabled: true, deletedAt: null, type, config: { integrationId } },
});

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

function serviceFor(rows: unknown[], fixtures: IntegrationFixture[] = []) {
  const { delegates, calls } = integrationDelegates(fixtures);
  const monitorFindMany = vi.fn(async () => rows);
  const prisma = {
    monitor: { findMany: monitorFindMany },
    ...delegates,
  } as unknown as PrismaClient;
  const service = createMonitorService({ prisma, auditLogs: fakeAuditLogs, planLimits: fakeLimits });
  return { service, calls, monitorFindMany };
}

async function routeFor(
  opts: { channels?: Binding[]; policy?: Policy } = {},
  fixtures: IntegrationFixture[] = [],
) {
  const page = await serviceFor([monitorRow(opts)], fixtures).service.list("org_1", { limit: 20 });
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

// ─── Coverage has to agree with what the delivery path will actually do ──────

/**
 * An enabled channel bound to a dead integration reaches nobody. The transport
 * refuses it (`resolveIntegration` honours `enabled`), so counting it as
 * coverage tells an operator a monitor is wired up when an outage on it would
 * be silent — the exact failure this badge exists to prevent.
 */
describe("a channel whose integration is not live", () => {
  it("contributes zero when the integration is DISABLED", async () => {
    expect(
      await routeFor({ channels: [viaIntegration(WEBHOOK_ID)] }, [
        { id: WEBHOOK_ID, type: "WEBHOOK", enabled: false },
      ]),
    ).toEqual({ activeChannelCount: 0, hasEscalationRoute: false, active: false });
  });

  it("contributes zero when the integration is SOFT-DELETED", async () => {
    expect(
      await routeFor({ channels: [viaIntegration(WEBHOOK_ID)] }, [
        { id: WEBHOOK_ID, type: "WEBHOOK", deletedAt: new Date("2026-12-01T00:00:00Z") },
      ]),
    ).toMatchObject({ activeChannelCount: 0, active: false });
  });

  it("contributes zero when the integration is MISSING entirely", async () => {
    expect(await routeFor({ channels: [viaIntegration(WEBHOOK_ID)] }, [])).toMatchObject({
      activeChannelCount: 0,
      active: false,
    });
  });

  it("contributes zero when the integration belongs to another organization", async () => {
    // The id comes from channel config. An unscoped lookup would let another
    // tenant's integration vouch for this monitor's coverage.
    expect(
      await routeFor({ channels: [viaIntegration(WEBHOOK_ID)] }, [
        { id: WEBHOOK_ID, type: "WEBHOOK", organizationId: "org_other" },
      ]),
    ).toMatchObject({ activeChannelCount: 0, active: false });
  });

  it("counts it once the integration is live", async () => {
    expect(
      await routeFor({ channels: [viaIntegration(WEBHOOK_ID)] }, [
        { id: WEBHOOK_ID, type: "WEBHOOK" },
      ]),
    ).toEqual({ activeChannelCount: 1, hasEscalationRoute: false, active: true });
  });

  it("applies to every integration-backed channel type", async () => {
    for (const type of ["WEBHOOK", "SLACK", "DISCORD", "TELEGRAM", "MICROSOFT_TEAMS"] as const) {
      expect(
        await routeFor({ channels: [viaIntegration(WEBHOOK_ID, type)] }, [
          { id: WEBHOOK_ID, type, enabled: false },
        ]),
        `${type} with a disabled integration`,
      ).toMatchObject({ activeChannelCount: 0, active: false });

      expect(
        await routeFor({ channels: [viaIntegration(WEBHOOK_ID, type)] }, [{ id: WEBHOOK_ID, type }]),
        `${type} with a live integration`,
      ).toMatchObject({ activeChannelCount: 1, active: true });
    }
  });
});

describe("destinations that cannot be disabled out from under a monitor", () => {
  it("keeps coverage for an enabled EMAIL channel", async () => {
    // Its own destination — no integration row exists to go dead.
    expect(
      await routeFor({
        channels: [
          {
            channelId: "ch_email",
            channel: { enabled: true, deletedAt: null, type: "EMAIL", config: { email: "a@b.test" } },
          },
        ],
      }),
    ).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("keeps coverage for a legacy inline-url webhook channel", async () => {
    // Stores its endpoint inline, so there is no integration to check — and
    // crucially, no integration lookup should conclude it is dead.
    expect(
      await routeFor({
        channels: [
          {
            channelId: "ch_inline",
            channel: {
              enabled: true,
              deletedAt: null,
              type: "WEBHOOK",
              config: { url: "https://legacy.test/hook" },
            },
          },
        ],
      }),
    ).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("keeps coverage from a valid escalation route when the only channel is dead", async () => {
    // Escalation can page a USER or a SCHEDULE, neither of which depends on an
    // integration, so a dead channel must not silence the policy.
    expect(
      await routeFor(
        {
          channels: [viaIntegration(WEBHOOK_ID)],
          policy: { deletedAt: null, steps: [{ targets: [{ id: "t_1" }] }] },
        },
        [{ id: WEBHOOK_ID, type: "WEBHOOK", enabled: false }],
      ),
    ).toEqual({ activeChannelCount: 0, hasEscalationRoute: true, active: true });
  });
});

describe("a monitor with more than one route", () => {
  it("stays covered when the webhook dies but an email channel remains", async () => {
    const route = await routeFor(
      {
        channels: [
          viaIntegration(WEBHOOK_ID, "WEBHOOK", "ch_wh"),
          {
            channelId: "ch_email",
            channel: { enabled: true, deletedAt: null, type: "EMAIL", config: { email: "a@b.test" } },
          },
        ],
      },
      [{ id: WEBHOOK_ID, type: "WEBHOOK", enabled: false }],
    );
    // The dead webhook drops out; the email keeps the monitor covered.
    expect(route).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("counts only the live integrations when several are bound", async () => {
    const route = await routeFor(
      {
        channels: [
          viaIntegration(WEBHOOK_ID, "WEBHOOK", "ch_a"),
          viaIntegration(OTHER_WEBHOOK_ID, "WEBHOOK", "ch_b"),
        ],
      },
      [
        { id: WEBHOOK_ID, type: "WEBHOOK", enabled: false },
        { id: OTHER_WEBHOOK_ID, type: "WEBHOOK" },
      ],
    );
    expect(route).toMatchObject({ activeChannelCount: 1, active: true });
  });
});

describe("never warn on what was not loaded", () => {
  it("keeps counting a binding whose channel state was not selected", async () => {
    // A false "Notifications off" on a monitor that IS wired up destroys trust
    // in the badge; a missing badge merely fails to help.
    const page = await serviceFor([
      { ...monitorRow(), channels: [{ channelId: "ch_1" }] },
    ]).service.list("org_1", { limit: 20 });
    expect(page.items[0]!.notificationRoute).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("keeps counting a channel whose type and config were not selected", async () => {
    // Cannot tell whether an integration is involved, so it must not be judged.
    expect(
      await routeFor({
        channels: [{ channelId: "ch_1", channel: { enabled: true, deletedAt: null } }],
      }),
    ).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("does not query integrations when no channel references one", async () => {
    const { service, calls } = serviceFor([
      monitorRow({
        channels: [
          {
            channelId: "ch_email",
            channel: { enabled: true, deletedAt: null, type: "EMAIL", config: { email: "a@b.test" } },
          },
        ],
      }),
    ]);
    await service.list("org_1", { limit: 20 });
    expect(calls).toHaveLength(0);
  });
});

// ─── The list page must not become a query per monitor ───────────────────────

describe("the list page batches integration lookups across the whole page", () => {
  /** N monitors, each bound to its own distinct webhook integration. */
  function page(monitorCount: number) {
    const fixtures: IntegrationFixture[] = [];
    const rows = Array.from({ length: monitorCount }, (_, i) => {
      const id = `018f5a2c-0000-7000-8000-${String(i).padStart(12, "0")}`;
      fixtures.push({ id, type: "WEBHOOK" });
      return { ...monitorRow({ channels: [viaIntegration(id, "WEBHOOK", `ch_${i}`)] }), id: `mon_${i}` };
    });
    return { rows, fixtures };
  }

  it("issues the same number of integration queries for 1, 25 and 200 monitors", async () => {
    const counts: number[] = [];
    for (const monitorCount of [1, 25, 200]) {
      const { rows, fixtures } = page(monitorCount);
      const { service, calls } = serviceFor(rows, fixtures);
      const result = await service.list("org_1", { limit: 500 });
      // Sanity: every monitor really did resolve, so this is not measuring a
      // query count on work that silently did not happen.
      expect(result.items).toHaveLength(monitorCount);
      expect(result.items.every((m) => m.notificationRoute!.activeChannelCount === 1)).toBe(true);
      counts.push(calls.length);
    }
    // Flat, not proportional: one WEBHOOK lookup per page either way.
    expect(counts).toEqual([1, 1, 1]);
  });

  it("asks for every referenced id in ONE query rather than one query each", async () => {
    const { rows, fixtures } = page(50);
    const { service, calls } = serviceFor(rows, fixtures);
    await service.list("org_1", { limit: 500 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.delegate).toBe("webhookIntegration");
    expect(calls[0]!.ids).toHaveLength(50);
    // And scoped, with the liveness predicate pushed into the database.
    expect(calls[0]!.where).toMatchObject({
      organizationId: "org_1",
      enabled: true,
      deletedAt: null,
    });
  });

  it("issues at most one query per integration TYPE, not per channel", async () => {
    const fixtures: IntegrationFixture[] = [];
    const rows = Array.from({ length: 20 }, (_, i) => {
      const types = ["WEBHOOK", "SLACK", "DISCORD", "TELEGRAM", "MICROSOFT_TEAMS"] as const;
      const channels = types.map((type, t) => {
        const id = `018f5a2c-000${t}-7000-8000-${String(i).padStart(12, "0")}`;
        fixtures.push({ id, type });
        return viaIntegration(id, type, `ch_${i}_${t}`);
      });
      return { ...monitorRow({ channels }), id: `mon_${i}` };
    });

    const { service, calls } = serviceFor(rows, fixtures);
    const result = await service.list("org_1", { limit: 500 });

    expect(result.items).toHaveLength(20);
    // 20 monitors × 5 channels = 100 integrations, resolved in 5 queries.
    expect(calls).toHaveLength(5);
    expect(new Set(calls.map((c) => c.delegate)).size).toBe(5);
    expect(calls.every((c) => c.ids.length === 20)).toBe(true);
  });

  it("deduplicates a shared integration into a single id in the query", async () => {
    // Many monitors routed through one shared webhook is the common shape.
    const rows = Array.from({ length: 30 }, (_, i) => ({
      ...monitorRow({ channels: [viaIntegration(WEBHOOK_ID, "WEBHOOK", `ch_${i}`)] }),
      id: `mon_${i}`,
    }));
    const { service, calls } = serviceFor(rows, [{ id: WEBHOOK_ID, type: "WEBHOOK" }]);
    await service.list("org_1", { limit: 500 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual([WEBHOOK_ID]);
  });
});

describe("monitor detail agrees with the list", () => {
  function detailService(channels: Binding[], fixtures: IntegrationFixture[]) {
    const { delegates } = integrationDelegates(fixtures);
    const prisma = {
      monitor: {
        findFirst: async () => ({
          ...monitorRow({ channels }),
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
      ...delegates,
    } as unknown as PrismaClient;
    return createMonitorService({ prisma, auditLogs: fakeAuditLogs, planLimits: fakeLimits });
  }

  it("reports zero coverage for a channel on a disabled integration", async () => {
    const detail = await detailService([viaIntegration(WEBHOOK_ID)], [
      { id: WEBHOOK_ID, type: "WEBHOOK", enabled: false },
    ]).get("org_1", "mon_1");

    expect(detail!.notificationRoute).toMatchObject({ activeChannelCount: 0, active: false });
    // The binding list stays complete, so the edit form still shows what is
    // selected — only the coverage count treats it as not reaching anyone.
    expect(detail!.boundChannelIds).toEqual(["ch_int"]);
  });

  it("reports coverage once that integration is live", async () => {
    const detail = await detailService([viaIntegration(WEBHOOK_ID)], [
      { id: WEBHOOK_ID, type: "WEBHOOK" },
    ]).get("org_1", "mon_1");
    expect(detail!.notificationRoute).toMatchObject({ activeChannelCount: 1, active: true });
  });

  it("gives the same answer as the list page for the same configuration", async () => {
    // The two pages read the same signal; disagreeing would be its own bug.
    const channels = [viaIntegration(WEBHOOK_ID)];
    const fixtures: IntegrationFixture[] = [{ id: WEBHOOK_ID, type: "WEBHOOK", enabled: false }];

    const detail = await detailService(channels, fixtures).get("org_1", "mon_1");
    const listed = await routeFor({ channels }, fixtures);
    expect(detail!.notificationRoute).toEqual(listed);
  });
});

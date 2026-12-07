import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import {
  discordAlertTransport,
  msTeamsAlertTransport,
  resolveIntegration,
  resolveSlackWebhookUrl,
  slackAlertTransport,
  telegramAlertTransport,
  webhookAlertTransport,
  type AlertChannelView,
  type AlertPayload,
  type IntegrationFinder,
} from "../src/index.js";

/**
 * A disabled integration does not deliver.
 *
 * The org-wide fan-out has always filtered `enabled: true`
 * (`integrations/dispatcher.ts` targetsFor), but the alert-channel path did
 * not — so disabling an integration stopped the org feed while every channel
 * bound to it kept sending through the credential that had just been switched
 * off. The dashboard shows one flat "Disabled" badge, not "unsubscribed", so
 * "mostly off" was not a distinction an operator could have known to expect;
 * and when the reason for disabling is a leaked webhook URL, it is the wrong
 * answer outright.
 */

const ORG = "org_1";
const INTEGRATION_ID = "018f5a2c-0000-7000-8000-000000000001";
const WEB_URL = "https://app.test";

const payload: AlertPayload = {
  kind: "opened",
  incidentId: "01a24e0a-8440-729e-957f-0d9422ca5757",
  monitorName: "Acme API",
  title: "Acme API is down",
  severity: "MAJOR",
  summary: "connect ECONNREFUSED 10.0.0.5:443",
  occurredAt: "2026-12-07T03:00:00.000Z",
};

const channel = (overrides: Partial<AlertChannelView> = {}): AlertChannelView => ({
  id: "ch_1",
  organizationId: ORG,
  type: "WEBHOOK",
  name: "Ops webhook",
  config: { integrationId: INTEGRATION_ID },
  ...overrides,
});

// ─── The shared resolver ─────────────────────────────────────────────────────

describe("resolveIntegration honours enabled", () => {
  function finder(row: Record<string, unknown> | null) {
    return {
      findFirst: vi.fn(async () => row),
    } as unknown as IntegrationFinder<Record<string, unknown>> & { findFirst: ReturnType<typeof vi.fn> };
  }

  it("resolves an enabled integration", async () => {
    const f = finder({ webhookUrl: "https://hooks.test/x", enabled: true });
    await expect(
      resolveIntegration(f, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack"),
    ).resolves.toMatchObject({ webhookUrl: "https://hooks.test/x" });
  });

  it("refuses a disabled integration", async () => {
    const f = finder({ webhookUrl: "https://hooks.test/x", enabled: false });
    await expect(
      resolveIntegration(f, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack"),
    ).rejects.toThrow(/is disabled/i);
  });

  it("tells the operator what to do about it", async () => {
    // This string reaches a FAILED delivery row and the test-send panel, so it
    // has to be actionable rather than just a refusal.
    const f = finder({ webhookUrl: "https://hooks.test/x", enabled: false });
    await expect(
      resolveIntegration(f, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Discord"),
    ).rejects.toThrow(/Discord integration.*disabled.*Settings → Integrations/is);
  });

  it("distinguishes disabled from deleted", async () => {
    // Different remedies: one is re-enable, the other is re-create or re-point.
    const gone = finder(null);
    await expect(
      resolveIntegration(gone, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack"),
    ).rejects.toThrow(/no longer exists/i);
  });

  it("always selects enabled, even when the caller omits it", async () => {
    // The resolver cannot check a column it did not read.
    const f = finder({ webhookUrl: "https://hooks.test/x", enabled: true });
    await resolveIntegration(f, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack");
    expect(f.findFirst).toHaveBeenCalledWith({
      where: { id: INTEGRATION_ID, organizationId: ORG, deletedAt: null },
      select: { webhookUrl: true, enabled: true },
    });
  });

  it("keeps the tenant and soft-delete scoping", async () => {
    // The id comes from tenant-supplied config; an unscoped read would let one
    // org deliver through another org's credential.
    const f = finder({ webhookUrl: "https://hooks.test/x", enabled: true });
    await resolveIntegration(f, "org_other", { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack");
    expect(f.findFirst.mock.calls[0]![0].where).toEqual({
      id: INTEGRATION_ID,
      organizationId: "org_other",
      deletedAt: null,
    });
  });

  it("delivers when the column is absent, rather than failing closed", async () => {
    // Defensive: a delegate that did not return the column leaves this
    // undefined, and an alerting path should fail toward sending.
    const f = finder({ webhookUrl: "https://hooks.test/x" });
    await expect(
      resolveIntegration(f, ORG, { integrationId: INTEGRATION_ID }, { webhookUrl: true }, "Slack"),
    ).resolves.toBeTruthy();
  });
});

// ─── Every transport, including Slack's formerly separate copy ───────────────

describe("every integration-backed transport refuses a disabled integration", () => {
  /** One prisma double whose five integration delegates all return `enabled`. */
  function prismaWith(enabled: boolean) {
    const row = {
      webhookUrl: "https://hooks.test/x",
      endpoint: "https://hooks.test/x",
      secret: "whsec_x",
      botToken: "bot:token",
      chatId: "-100123",
      enabled,
    };
    const delegate = { findFirst: async () => row };
    return {
      slackIntegration: delegate,
      discordIntegration: delegate,
      webhookIntegration: delegate,
      telegramIntegration: delegate,
      msTeamsIntegration: delegate,
    } as unknown as PrismaClient;
  }

  /** Fails the test if a request is ever made. */
  const noSend = (() => {
    throw new Error("a disabled integration must not be contacted");
  }) as never;

  const cases = [
    ["WEBHOOK", webhookAlertTransport, "Webhook"],
    ["SLACK", slackAlertTransport, "Slack"],
    ["DISCORD", discordAlertTransport, "Discord"],
    ["TELEGRAM", telegramAlertTransport, "Telegram"],
    ["MICROSOFT_TEAMS", msTeamsAlertTransport, "Microsoft Teams"],
  ] as const;

  for (const [type, makeTransport, label] of cases) {
    it(`${label}: refuses, and sends nothing`, async () => {
      const transport = makeTransport({ prisma: prismaWith(false), webUrl: WEB_URL, fetchImpl: noSend });
      await expect(transport(channel({ type }), payload)).rejects.toThrow(/is disabled/i);
    });
  }

  for (const [type, makeTransport, label] of cases) {
    it(`${label}: still delivers when enabled`, async () => {
      const calls: string[] = [];
      const fetchImpl = (async (url: string) => {
        calls.push(url);
        return { ok: true, status: 200, text: async () => "ok", headers: { get: () => null } };
      }) as never;
      const transport = makeTransport({ prisma: prismaWith(true), webUrl: WEB_URL, fetchImpl });
      await transport(channel({ type }), payload);
      expect(calls).toHaveLength(1);
    });
  }
});

describe("Slack's own entry point is covered by the same check", () => {
  it("refuses a disabled Slack integration", async () => {
    // This was a SECOND copy of the lookup that checked neither `enabled` nor
    // anything else the shared one did. Fixing only the shared resolver would
    // have left Slack delivering.
    const prisma = {
      slackIntegration: { findFirst: async () => ({ webhookUrl: "https://hooks.slack.test/x", enabled: false }) },
    } as unknown as PrismaClient;
    await expect(resolveSlackWebhookUrl(prisma, ORG, { integrationId: INTEGRATION_ID })).rejects.toThrow(
      /Slack integration.*is disabled/i,
    );
  });

  it("resolves an enabled one to its URL", async () => {
    const prisma = {
      slackIntegration: { findFirst: async () => ({ webhookUrl: "https://hooks.slack.test/x", enabled: true }) },
    } as unknown as PrismaClient;
    await expect(resolveSlackWebhookUrl(prisma, ORG, { integrationId: INTEGRATION_ID })).resolves.toBe(
      "https://hooks.slack.test/x",
    );
  });
});

describe("channels with no integration are unaffected", () => {
  it("a legacy inline-url webhook channel still delivers", async () => {
    // There is no integration row to disable, so there is nothing to honour.
    const calls: string[] = [];
    const prisma = {
      webhookIntegration: { findFirst: async () => ({ endpoint: "x", secret: null, enabled: false }) },
    } as unknown as PrismaClient;
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200, text: async () => "", headers: { get: () => null } };
    }) as never;

    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(
      channel({ config: { url: "https://legacy.test/hook" } }),
      payload,
    );
    expect(calls).toEqual(["https://legacy.test/hook"]);
  });
});

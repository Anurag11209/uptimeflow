import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import {
  DiscordMessageBuilder,
  MsTeamsMessageBuilder,
  SlackMessageBuilder,
  TelegramMessageBuilder,
  WebhookMessageBuilder,
} from "@backend-uptime/notifications";
import {
  toAlertEvent,
  toSlackAlertEvent,
  webhookAlertTransport,
  type AlertChannelView,
  type AlertPayload,
} from "../src/index.js";

/**
 * Recovery wording on integration-backed alert channels.
 *
 * `title` and `summary` are read off the incident row, which is written when
 * the incident OPENS and never rewritten on resolve. Every builder renders
 * `title` as the headline and `summary` as the body, so passing them straight
 * through made a resolved incident arrive as a fresh outage: "Acme API is down"
 * with the original connection error underneath.
 *
 * The incident below is realistic in exactly the way that matters — a stored
 * title that says "is down" and a summary holding a connection error. An
 * assertion written against a payload with a null summary (or one that only
 * checks `event` and `status`, as the previous tests did) passes whether or not
 * the bug is present.
 */

const INCIDENT_ID = "01a24df5-3cbc-73e8-aa20-abb8c893b81b";
const STORED_TITLE = "Acme API is down";
const STORED_SUMMARY = "connect ECONNREFUSED 10.0.0.5:443";
const WEB_URL = "https://app.test";
const EXPECTED_LINK = `${WEB_URL}/dashboard/incidents/${INCIDENT_ID}`;

const outage: AlertPayload = {
  kind: "opened",
  incidentId: INCIDENT_ID,
  monitorName: "Acme API",
  title: STORED_TITLE,
  severity: "MAJOR",
  summary: STORED_SUMMARY,
  occurredAt: "2026-12-07T00:44:07.000Z",
};

// Same stored fields — only `kind` differs, which is exactly the production
// shape: resolving an incident does not rewrite its title or summary.
const recovery: AlertPayload = { ...outage, kind: "resolved", occurredAt: "2026-12-07T00:44:37.000Z" };

describe("toAlertEvent — resolved", () => {
  it("replaces the stored outage title and summary with recovery wording", () => {
    const event = toAlertEvent(recovery, WEB_URL);

    expect(event.title).toBe("Acme API has recovered");
    expect(event.summary).toBe("Acme API is responding normally again.");
    // The two strings that made a recovery read as an outage.
    expect(event.title).not.toContain("is down");
    expect(event.summary).not.toContain("ECONNREFUSED");
  });

  it("keeps the event name and status contract", () => {
    expect(toAlertEvent(recovery, WEB_URL)).toMatchObject({
      event: "incident.resolved",
      status: "RESOLVED",
    });
  });

  it("preserves the incident identity and link", () => {
    // How a responder reaches the incident, and how a receiver correlates the
    // recovery with the outage it already recorded.
    const event = toAlertEvent(recovery, WEB_URL);
    expect(event.url).toBe(EXPECTED_LINK);
    expect(event.url).toContain(INCIDENT_ID);
    expect(toAlertEvent(outage, WEB_URL).url).toBe(event.url);
  });

  it("leaves severity as the incident's own severity", () => {
    // `status` carries the state; `severity` describes the incident. A resolved
    // major incident renders "Status: RESOLVED / Severity: MAJOR", which is
    // correct — rewriting severity to "RESOLVED" would break the contract the
    // builders read.
    expect(toAlertEvent(recovery, WEB_URL).severity).toBe("MAJOR");
    expect(toAlertEvent({ ...recovery, severity: null }, WEB_URL).severity).toBeUndefined();
  });

  it("names the monitor even when the stored title is unhelpful", () => {
    const event = toAlertEvent({ ...recovery, title: "???" }, WEB_URL);
    expect(event.title).toBe("Acme API has recovered");
  });
});

describe("toAlertEvent — opened is unchanged", () => {
  it("still carries the stored title, summary and severity", () => {
    expect(toAlertEvent(outage, WEB_URL)).toMatchObject({
      event: "incident.opened",
      status: "DOWN",
      title: STORED_TITLE,
      summary: STORED_SUMMARY,
      severity: "MAJOR",
      monitorName: "Acme API",
      url: EXPECTED_LINK,
      timestamp: "2026-12-07T00:44:07.000Z",
    });
  });

  it("still omits a null summary rather than inventing one", () => {
    expect(toAlertEvent({ ...outage, summary: null }, WEB_URL).summary).toBeUndefined();
  });
});

describe("the two mappers cannot drift again", () => {
  it("toSlackAlertEvent delegates to toAlertEvent", () => {
    // They were separate copies, and the recovery fix landed in neither. This
    // is the assertion that would have caught that.
    expect(toSlackAlertEvent(recovery, WEB_URL)).toEqual(toAlertEvent(recovery, WEB_URL));
    expect(toSlackAlertEvent(outage, WEB_URL)).toEqual(toAlertEvent(outage, WEB_URL));
  });
});

// ─── Rendered output, per channel ─────────────────────────────────────────────

/**
 * Asserting on the mapper alone would not prove a customer sees the right
 * thing: each provider has its own builder, and `title`/`summary` land in
 * different places in each. These check the rendered payload actually sent.
 */
describe("rendered recovery output per channel", () => {
  const recoveryEvent = toAlertEvent(recovery, WEB_URL);
  const outageEvent = toAlertEvent(outage, WEB_URL);

  function assertRendered(label: string, rendered: unknown, outageRendered: unknown) {
    const text = JSON.stringify(rendered);
    const outageText = JSON.stringify(outageRendered);

    // Recovery: says recovered, and neither stale string survives anywhere in
    // the payload — headline, body, fallback text or embed field.
    expect(text, `${label}: recovery headline`).toContain("Acme API has recovered");
    expect(text, `${label}: stale outage title`).not.toContain("Acme API is down");
    expect(text, `${label}: stale connection error`).not.toContain("ECONNREFUSED");
    expect(text, `${label}: status`).toContain("RESOLVED");
    expect(text, `${label}: incident link`).toContain(INCIDENT_ID);

    // Outage is untouched by this change.
    expect(outageText, `${label}: outage headline`).toContain("Acme API is down");
    expect(outageText, `${label}: outage cause`).toContain("ECONNREFUSED");
    expect(outageText, `${label}: outage link`).toContain(INCIDENT_ID);
  }

  it("Slack", () => {
    assertRendered(
      "slack",
      SlackMessageBuilder.build(recoveryEvent),
      SlackMessageBuilder.build(outageEvent),
    );
  });

  it("Discord", () => {
    assertRendered(
      "discord",
      DiscordMessageBuilder.build(recoveryEvent),
      DiscordMessageBuilder.build(outageEvent),
    );
  });

  it("Telegram", () => {
    assertRendered(
      "telegram",
      TelegramMessageBuilder.build("-1001234567890", recoveryEvent),
      TelegramMessageBuilder.build("-1001234567890", outageEvent),
    );
  });

  it("Microsoft Teams", () => {
    assertRendered(
      "msteams",
      MsTeamsMessageBuilder.build(recoveryEvent),
      MsTeamsMessageBuilder.build(outageEvent),
    );
  });

  it("Webhook (signed envelope)", () => {
    assertRendered(
      "webhook",
      WebhookMessageBuilder.build(recoveryEvent),
      WebhookMessageBuilder.build(outageEvent),
    );
    // The envelope a customer receiver parses, field by field.
    expect(WebhookMessageBuilder.build(recoveryEvent)).toEqual({
      event: "incident.resolved",
      timestamp: "2026-12-07T00:44:37.000Z",
      data: {
        title: "Acme API has recovered",
        summary: "Acme API is responding normally again.",
        monitorName: "Acme API",
        organizationName: undefined,
        status: "RESOLVED",
        severity: "MAJOR",
        url: EXPECTED_LINK,
      },
    });
  });
});

// ─── Legacy raw webhook format stays byte-compatible ─────────────────────────

describe("legacy inline-url webhook channels are unaffected", () => {
  function harness() {
    const calls: Array<{ url: string; body: string }> = [];
    const prisma = { webhookIntegration: { findFirst: async () => null } } as unknown as PrismaClient;
    const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, body: init.body as string });
      return {
        ok: true,
        status: 200,
        text: async () => "",
        headers: { get: () => null },
      };
    }) as never;
    return { prisma, calls, fetchImpl };
  }

  const channel = (config: unknown): AlertChannelView => ({
    id: "ch_1",
    organizationId: "org_1",
    type: "WEBHOOK",
    name: "Legacy receiver",
    config,
  });

  it("still sends the raw AlertPayload verbatim on a recovery", async () => {
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(
      channel({ url: "https://legacy.test/hook" }),
      recovery,
    );

    // Byte-identical to the stored payload. These receivers were built against
    // this shape and read `kind` to tell the transitions apart, so the stored
    // title is CORRECT to leave in place here — re-wording it would be the
    // breaking change.
    expect(calls[0]!.body).toBe(JSON.stringify(recovery));
    const sent = JSON.parse(calls[0]!.body);
    expect(sent.kind).toBe("resolved");
    expect(sent.title).toBe(STORED_TITLE);
    expect(sent.summary).toBe(STORED_SUMMARY);
    // No envelope keys: this path does not go through toAlertEvent at all.
    expect(sent).not.toHaveProperty("event");
    expect(sent).not.toHaveProperty("data");
  });

  it("still sends the raw AlertPayload verbatim on an outage", async () => {
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(
      channel({ url: "https://legacy.test/hook" }),
      outage,
    );
    expect(calls[0]!.body).toBe(JSON.stringify(outage));
  });
});

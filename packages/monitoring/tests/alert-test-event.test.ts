import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import {
  DiscordMessageBuilder,
  MsTeamsMessageBuilder,
  SlackMessageBuilder,
  TelegramMessageBuilder,
  WebhookMessageBuilder,
  eventStyle,
  verifySignature,
} from "@backend-uptime/notifications";
import {
  toAlertEvent,
  toSlackAlertEvent,
  webhookAlertTransport,
  type AlertChannelView,
  type AlertPayload,
} from "../src/index.js";

/**
 * Channel test sends carry their own event name.
 *
 * A test used to arrive as `incident.opened` with `status: DOWN` — the same
 * event a real outage produces. A receiver that routes on the event name (open
 * a ticket, page the on-call engineer) could not tell a button press from a
 * service going down, and the only hint was prose in the title.
 */

const WEB_URL = "https://app.test";
const DELIVERY_ID = "01a24df4-14eb-77c6-950b-820b803856c3";

/** What the processor builds for a channel test (see createAlertProcessor). */
const testSend: AlertPayload = {
  kind: "test",
  incidentId: DELIVERY_ID,
  monitorName: "Ops webhook",
  title: "Test alert from Ops webhook",
  severity: "TEST",
  summary: "If you can read this, this channel can page you. No incident was created.",
  occurredAt: "2026-12-07T01:06:51.000Z",
};

const outage: AlertPayload = {
  kind: "opened",
  incidentId: "01a24e0a-8440-729e-957f-0d9422ca5757",
  monitorName: "Acme API",
  title: "Acme API is down",
  severity: "MAJOR",
  summary: "connect ECONNREFUSED 10.0.0.5:443",
  occurredAt: "2026-12-07T01:07:21.000Z",
};

const recovery: AlertPayload = { ...outage, kind: "resolved" };

describe("a test send is its own event", () => {
  it("maps to alert.test, never incident.opened", () => {
    const event = toAlertEvent(testSend, WEB_URL);
    expect(event.event).toBe("alert.test");
    // The specific confusion this closes.
    expect(event.event).not.toBe("incident.opened");
  });

  it("marks the status TEST rather than DOWN", () => {
    expect(toAlertEvent(testSend, WEB_URL).status).toBe("TEST");
  });

  it("identifies itself as a test in the human-readable fields too", () => {
    // Belt and braces: a receiver routes on the event name, a human reads these.
    const event = toAlertEvent(testSend, WEB_URL);
    expect(event.title).toContain("Test alert");
    expect(event.summary).toContain("No incident was created");
    expect(event.severity).toBe("TEST");
  });

  it("omits monitorName, because a channel test is not about a monitor", () => {
    // Naming one would invite a receiver to attribute a test to a service that
    // is perfectly healthy.
    expect(toAlertEvent(testSend, WEB_URL).monitorName).toBeUndefined();
  });

  it("links somewhere that exists instead of a non-existent incident", () => {
    const event = toAlertEvent(testSend, WEB_URL);
    expect(event.url).toBe(`${WEB_URL}/dashboard/settings/alert-channels`);
    // Previously the delivery id was used as an incident id, producing a link
    // to an incident page that cannot resolve.
    expect(event.url).not.toContain(DELIVERY_ID);
    expect(event.url).not.toContain("/incidents/");
  });

  it("renders in a neutral style, not the incident palette", () => {
    const style = eventStyle("alert.test");
    expect(style.label).toBe("Test alert");
    // Must not look like an incident at a glance either.
    expect(style.hex).not.toBe(eventStyle("incident.opened").hex);
    expect(style.slackColor).not.toBe("danger");
  });

  it("is reached identically through the Slack entry point", () => {
    expect(toSlackAlertEvent(testSend, WEB_URL)).toEqual(toAlertEvent(testSend, WEB_URL));
  });
});

describe("genuine incident contracts are untouched", () => {
  it("still emits incident.opened / DOWN with the stored cause", () => {
    expect(toAlertEvent(outage, WEB_URL)).toMatchObject({
      event: "incident.opened",
      status: "DOWN",
      title: "Acme API is down",
      summary: "connect ECONNREFUSED 10.0.0.5:443",
      severity: "MAJOR",
      monitorName: "Acme API",
      url: `${WEB_URL}/dashboard/incidents/${outage.incidentId}`,
    });
  });

  it("still emits incident.resolved / RESOLVED with recovery wording", () => {
    expect(toAlertEvent(recovery, WEB_URL)).toMatchObject({
      event: "incident.resolved",
      status: "RESOLVED",
      title: "Acme API has recovered",
      monitorName: "Acme API",
      url: `${WEB_URL}/dashboard/incidents/${outage.incidentId}`,
    });
  });

  it("keeps the incident link on both real transitions", () => {
    for (const p of [outage, recovery]) {
      expect(toAlertEvent(p, WEB_URL).url).toContain(p.incidentId);
    }
  });
});

// ─── Rendered output, per channel ─────────────────────────────────────────────

describe("every channel renders a test as a test", () => {
  const event = toAlertEvent(testSend, WEB_URL);

  function assertTestRender(label: string, rendered: unknown) {
    const text = JSON.stringify(rendered);
    expect(text, `${label}: names itself a test`).toContain("Test alert");
    expect(text, `${label}: status`).toContain("TEST");
    // Nothing in the payload should read as a live incident.
    expect(text, `${label}: no DOWN status`).not.toContain('"DOWN"');
    expect(text, `${label}: no incident link`).not.toContain("/dashboard/incidents/");
  }

  it("Slack", () => assertTestRender("slack", SlackMessageBuilder.build(event)));
  it("Discord", () => assertTestRender("discord", DiscordMessageBuilder.build(event)));
  it("Telegram", () =>
    assertTestRender("telegram", TelegramMessageBuilder.build("-1001234567890", event)));
  it("Microsoft Teams", () => assertTestRender("msteams", MsTeamsMessageBuilder.build(event)));

  it("Webhook envelope, field by field", () => {
    expect(WebhookMessageBuilder.build(event)).toEqual({
      event: "alert.test",
      timestamp: "2026-12-07T01:06:51.000Z",
      data: {
        title: "Test alert from Ops webhook",
        summary: "If you can read this, this channel can page you. No incident was created.",
        monitorName: undefined,
        organizationName: undefined,
        status: "TEST",
        severity: "TEST",
        url: `${WEB_URL}/dashboard/settings/alert-channels`,
      },
    });
  });
});

// ─── The real destination and signing path ───────────────────────────────────

describe("a test exercises the real destination and signing path", () => {
  const SECRET = "whsec_test_secret_value_0123456789abcdef";
  const INTEGRATION_ID = "018f5a2c-0000-7000-8000-000000000001";
  const ENDPOINT = "https://hooks.acme.test/uptimeflow";

  function harness() {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const prisma = {
      webhookIntegration: {
        findFirst: async ({ where }: { where: { id: string; organizationId: string } }) =>
          where.id === INTEGRATION_ID && where.organizationId === "org_1"
            ? { endpoint: ENDPOINT, secret: SECRET }
            : null,
      },
    } as unknown as PrismaClient;
    const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
      calls.push({
        url,
        headers: init.headers as Record<string, string>,
        body: init.body as string,
      });
      return { ok: true, status: 200, text: async () => "", headers: { get: () => null } };
    }) as never;
    return { prisma, calls, fetchImpl };
  }

  const channel: AlertChannelView = {
    id: "ch_1",
    organizationId: "org_1",
    type: "WEBHOOK",
    name: "Ops webhook",
    config: { integrationId: INTEGRATION_ID },
  };

  it("resolves the configured integration and POSTs to its real endpoint", async () => {
    // A test that went somewhere else, or skipped resolution, would pass while
    // the destination a real alert uses was broken.
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(channel, testSend);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ENDPOINT);
  });

  it("signs the test with the integration secret, verifiably", async () => {
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(channel, testSend);
    const { headers, body } = calls[0]!;
    expect(
      verifySignature(SECRET, headers["X-UptimeFlow-Timestamp"]!, body, headers["X-UptimeFlow-Signature"]!),
    ).toBe(true);
    expect(
      verifySignature("wrong-secret", headers["X-UptimeFlow-Timestamp"]!, body, headers["X-UptimeFlow-Signature"]!),
    ).toBe(false);
  });

  it("announces alert.test in the event header receivers route on", async () => {
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(channel, testSend);
    expect(calls[0]!.headers["X-UptimeFlow-Event"]).toBe("alert.test");
  });

  it("fails a test whose integration is gone, rather than reporting success", async () => {
    const { prisma, calls, fetchImpl } = harness();
    await expect(
      webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(
        { ...channel, config: { integrationId: "018f5a2c-0000-7000-8000-0000000000ff" } },
        testSend,
      ),
    ).rejects.toThrow(/no longer exists/i);
    expect(calls).toHaveLength(0);
  });

  it("leaves the legacy raw webhook body untouched for a test", async () => {
    // Inline-url channels never went through the mapper; they receive the raw
    // payload, and `kind: "test"` is how those receivers tell it apart.
    const { prisma, calls, fetchImpl } = harness();
    await webhookAlertTransport({ prisma, webUrl: WEB_URL, fetchImpl })(
      { ...channel, config: { url: "https://legacy.test/hook" } },
      testSend,
    );
    expect(calls[0]!.body).toBe(JSON.stringify(testSend));
    expect(JSON.parse(calls[0]!.body).kind).toBe("test");
  });
});

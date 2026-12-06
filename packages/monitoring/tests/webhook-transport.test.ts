import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@backend-uptime/db";
import { verifySignature } from "@backend-uptime/notifications";
import {
  parseWebhookChannelConfig,
  webhookAlertTransport,
  type AlertChannelView,
  type AlertPayload,
} from "../src/index.js";

/**
 * The WEBHOOK transport used to read `config.url`, while the UI stored
 * `{ integrationId }` — so every channel created in the dashboard threw
 * "webhook channel is missing a url" on every send. These cover the resolution
 * both ways, the tenant guard, and that the signed-payload contract matches the
 * Integrations path.
 */

const INTEGRATION_ID = "018f5a2c-0000-7000-8000-000000000001";
const OTHER_ORG_ID = "018f5a2c-0000-7000-8000-00000000ffff";

const channel = (config: unknown): AlertChannelView => ({
  id: "ch_1",
  organizationId: "org_1",
  type: "WEBHOOK",
  name: "Pager bridge",
  config,
});

const payload: AlertPayload = {
  kind: "opened",
  incidentId: "inc_1",
  monitorName: "Acme API",
  title: "Acme API is down",
  severity: "MAJOR",
  summary: "connect ECONNREFUSED",
  occurredAt: "2026-12-07T10:00:00.000Z",
};

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface Row {
  endpoint: string;
  secret: string | null;
  /** Owning tenant. Modelled explicitly so the scoping assertion is real: a
   *  fake that ignored it would pass no matter what the query filtered on. */
  organizationId: string;
}

function harness(rows: Record<string, Row>) {
  const calls: Captured[] = [];
  const prisma = {
    webhookIntegration: {
      findFirst: async ({
        where,
      }: {
        where: { id: string; organizationId: string; deletedAt: null };
      }) => {
        const row = rows[where.id];
        // Exactly what Postgres does with `WHERE id = ? AND organizationId = ?`:
        // another org's integration is simply not found.
        if (!row || row.organizationId !== where.organizationId) return null;
        return { endpoint: row.endpoint, secret: row.secret };
      },
    },
  } as unknown as PrismaClient;

  const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: init.body as string,
    });
    return { ok: true, status: 204, text: async () => "" };
  }) as never;

  return { prisma, calls, fetchImpl };
}

const integration: Row = {
  endpoint: "https://hooks.acme.test/uptimeflow",
  secret: "shhh-secret",
  organizationId: "org_1",
};

describe("resolving an integration-backed webhook channel", () => {
  it("POSTs to the resolved endpoint — the case that was broken", async () => {
    const { prisma, calls, fetchImpl } = harness({ [INTEGRATION_ID]: integration });

    const result = await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ integrationId: INTEGRATION_ID }),
      payload,
    );

    expect(result).toEqual({ providerMessageId: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(integration.endpoint);
  });

  it("signs the exact bytes sent, verifiably with the integration secret", async () => {
    const { prisma, calls, fetchImpl } = harness({ [INTEGRATION_ID]: integration });
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ integrationId: INTEGRATION_ID }),
      payload,
    );

    const { headers, body } = calls[0]!;
    expect(headers["X-UptimeFlow-Event"]).toBe("incident.opened");
    const timestamp = headers["X-UptimeFlow-Timestamp"]!;
    expect(
      verifySignature(integration.secret, timestamp, body, headers["X-UptimeFlow-Signature"]!),
    ).toBe(true);
    // Wrong secret must not verify — proves the signature is real, not decorative.
    expect(verifySignature("wrong", timestamp, body, headers["X-UptimeFlow-Signature"]!)).toBe(
      false,
    );
  });

  it("sends the same event contract as the Integrations path", async () => {
    const { prisma, calls, fetchImpl } = harness({ [INTEGRATION_ID]: integration });
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ integrationId: INTEGRATION_ID }),
      payload,
    );

    const sent = JSON.parse(calls[0]!.body) as Record<string, unknown>;
    expect(sent).toMatchObject({ event: "incident.opened" });
    expect(JSON.stringify(sent)).toContain("Acme API");
    // Deep link must match the Next.js route.
    expect(JSON.stringify(sent)).toContain("https://app.test/dashboard/incidents/inc_1");
  });

  it("maps a recovery to incident.resolved", async () => {
    const { prisma, calls, fetchImpl } = harness({ [INTEGRATION_ID]: integration });
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ integrationId: INTEGRATION_ID }),
      { ...payload, kind: "resolved" },
    );
    expect(calls[0]!.headers["X-UptimeFlow-Event"]).toBe("incident.resolved");
  });

  it("signs with an empty key when the integration has no secret", async () => {
    const { prisma, calls, fetchImpl } = harness({
      [INTEGRATION_ID]: { ...integration, secret: null },
    });
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ integrationId: INTEGRATION_ID }),
      payload,
    );
    // Still delivers; the signature is simply not meaningfully verifiable.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["X-UptimeFlow-Signature"]).toMatch(/^sha256=/);
  });
});

describe("tenant isolation", () => {
  it("refuses an integration id belonging to another organization", async () => {
    const { prisma, calls, fetchImpl } = harness({
      [OTHER_ORG_ID]: { ...integration, organizationId: "org_2" },
    });

    await expect(
      webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
        // Channel is in org_1; the config points at another org's integration.
        channel({ integrationId: OTHER_ORG_ID }),
        payload,
      ),
    ).rejects.toThrow(/no longer exists/i);
    // Critically: nothing was sent anywhere.
    expect(calls).toHaveLength(0);
  });

  it("fails clearly when the integration has been deleted", async () => {
    const { prisma, calls, fetchImpl } = harness({});
    await expect(
      webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
        channel({ integrationId: INTEGRATION_ID }),
        payload,
      ),
    ).rejects.toThrow(/webhook integration for this channel no longer exists/i);
    expect(calls).toHaveLength(0);
  });
});

describe("legacy inline-url channels keep working", () => {
  it("delivers to a raw url stored on the channel", async () => {
    // These were the only WEBHOOK channels that could deliver before this
    // change, so they must not regress.
    const { prisma, calls, fetchImpl } = harness({});
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ url: "https://legacy.acme.test/hook" }),
      payload,
    );
    expect(calls[0]!.url).toBe("https://legacy.acme.test/hook");
  });

  it("prefers an inline url over an integration id when both are present", async () => {
    const { prisma, calls, fetchImpl } = harness({ [INTEGRATION_ID]: integration });
    await webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
      channel({ url: "https://legacy.acme.test/hook", integrationId: INTEGRATION_ID }),
      payload,
    );
    expect(calls[0]!.url).toBe("https://legacy.acme.test/hook");
  });
});

describe("error reporting", () => {
  it("throws with the status and body on a non-2xx response", async () => {
    const { prisma } = harness({ [INTEGRATION_ID]: integration });
    const fetchImpl = (async () => ({
      ok: false,
      status: 500,
      text: async () => "upstream exploded",
    })) as never;

    await expect(
      webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
        channel({ integrationId: INTEGRATION_ID }),
        payload,
      ),
    ).rejects.toThrow(/responded 500.*upstream exploded/s);
  });

  it("reports an unreachable endpoint as unreachable, not as 'responded 0'", async () => {
    const { prisma } = harness({ [INTEGRATION_ID]: integration });
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as never;

    await expect(
      webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
        channel({ integrationId: INTEGRATION_ID }),
        payload,
      ),
    ).rejects.toThrow(/could not be reached.*ECONNREFUSED/s);
  });

  it("rejects a non-http(s) endpoint before any request", async () => {
    // Full SSRF coverage lives in packages/notifications/tests/ssrf.test.ts.
    // It cannot be asserted here: this package's vitest config sets
    // SSRF_ALLOW_PRIVATE_NETWORKS=true so the probe tests can reach loopback
    // fixtures. A bad protocol is rejected regardless of that flag, which at
    // least proves the guard is on the path.
    const { prisma, calls, fetchImpl } = harness({
      [INTEGRATION_ID]: { ...integration, endpoint: "file:///etc/passwd" },
    });

    await expect(
      webhookAlertTransport({ prisma, webUrl: "https://app.test", fetchImpl })(
        channel({ integrationId: INTEGRATION_ID }),
        payload,
      ),
    ).rejects.toThrow(/could not be reached/i);
    expect(calls).toHaveLength(0);
  });
});

describe("parseWebhookChannelConfig", () => {
  it("accepts both supported shapes", () => {
    expect(parseWebhookChannelConfig({ integrationId: INTEGRATION_ID })).toEqual({
      kind: "integration",
      integrationId: INTEGRATION_ID,
    });
    expect(parseWebhookChannelConfig({ url: " https://x.test/h " })).toEqual({
      kind: "inline",
      url: "https://x.test/h",
    });
  });

  it("gives an operator-safe message for an empty config", () => {
    // The old transport said "missing a url", which pointed at the wrong field
    // for every channel the UI had ever created.
    expect(() => parseWebhookChannelConfig({})).toThrow(/must include an integrationId/i);
    expect(() => parseWebhookChannelConfig(null)).toThrow(/must include an integrationId/i);
    expect(() => parseWebhookChannelConfig(undefined)).toThrow(/must include an integrationId/i);
  });

  it("distinguishes a malformed id from a missing one", () => {
    expect(() => parseWebhookChannelConfig({ integrationId: "not-a-uuid" })).toThrow(
      /not a valid id/i,
    );
  });

  it("ignores a blank url rather than treating it as inline", () => {
    expect(() => parseWebhookChannelConfig({ url: "   " })).toThrow(/must include an integrationId/i);
  });
});

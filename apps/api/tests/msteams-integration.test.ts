import { describe, expect, it } from "vitest";
import request from "supertest";
import type { PrismaClient } from "@backend-uptime/db";
import type { IntegrationDispatcher } from "@backend-uptime/monitoring";
import { isMsTeamsWebhookUrl } from "../src/routes/integrations/msteams.js";
import { buildServer, headerGetSession } from "./helpers.js";

/**
 * Regression: the Microsoft Teams webhook URL was checked by matching the text
 * of the URL, without a boundary before the domain:
 *
 *     /^https:\/\/[a-z0-9.-]*powerplatform\.com\//
 *     /^https:\/\/[a-z0-9.-]*(?:outlook\.office|office)\.com\/webhook/
 *
 * "evilpowerplatform.com" and "evil-office.com" satisfy those, and anyone can
 * register them. A Teams integration is meant to deliver to Microsoft only —
 * it is one of the destinations the API process itself sends to when the test
 * button is pressed — so the check has to be made on the host.
 *
 * The same patterns also refused the URLs Teams actually hands out
 * (`prod-12.westus.logic.azure.com:443/…`), which the host check accepts.
 */

const BASE = "/v1/organizations/org_demo/integrations/msteams";

const GENUINE = [
  // Workflows / Power Automate, as copied from Teams — with and without the port.
  "https://prod-12.westus.logic.azure.com:443/workflows/0a1b2c/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abc",
  "https://prod-1.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke",
  "https://default0a1b2c3d.4e.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/0a1b/triggers/manual/paths/invoke?api-version=1&sig=abc",
  "https://default0a1b2c3d.4e.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/0a1b",
  // Retired Office 365 connectors.
  "https://outlook.office.com/webhook/0a1b@2c3d/IncomingWebhook/4e5f/6a7b",
  "https://contoso.webhook.office.com/webhookb2/0a1b@2c3d/IncomingWebhook/4e5f/6a7b",
  "HTTPS://PROD-1.WESTUS.LOGIC.AZURE.COM/workflows/abc",
];

const LOOKALIKE = [
  // Registrable domains that merely end with the same letters.
  "https://evilpowerplatform.com/powerautomate/x",
  "https://attacker-powerplatform.com/x",
  "https://evil-office.com/webhook/x",
  "https://notoffice.com/webhookb2/x",
  "https://evillogic.azure.com.attacker.example/workflows/x",
  // The trusted name somewhere other than the end of the host.
  "https://prod-1.westus.logic.azure.com.attacker.example/workflows/x",
  "https://outlook.office.com.attacker.example/webhook/x",
  "https://attacker.example/webhook?next=https://outlook.office.com/webhook/x",
  "https://attacker.example/#.logic.azure.com/",
  "https://prod-1.westus.logic.azure.com@attacker.example/workflows/x",
  "https://attacker.example\\.logic.azure.com/workflows/x",
  // The bare domains are not webhook hosts.
  "https://powerplatform.com/x",
  "https://logic.azure.com/x",
  "https://office.com/webhook/x",
];

const MALFORMED = [
  "http://prod-1.westus.logic.azure.com/workflows/x", // not https
  "https://prod-1.westus.logic.azure.com:8443/workflows/x", // not the default port
  "https://user:pass@prod-1.westus.logic.azure.com/workflows/x", // embedded credentials
  "https://www.office.com/launch/teams", // an Office page, not a connector
  "https://203.0.113.10/webhook/x",
  "ftp://prod-1.westus.logic.azure.com/x",
  "not a url",
  "",
];

describe("isMsTeamsWebhookUrl", () => {
  it.each(GENUINE)("accepts %s", (url) => {
    expect(isMsTeamsWebhookUrl(url)).toBe(true);
  });

  it.each(LOOKALIKE)("rejects the look-alike %s", (url) => {
    expect(isMsTeamsWebhookUrl(url)).toBe(false);
  });

  it.each(MALFORMED)("rejects %s", (url) => {
    expect(isMsTeamsWebhookUrl(url)).toBe(false);
  });
});

// ── Through the API ──────────────────────────────────────────────────────────

const row = {
  id: "mt_1",
  name: "Ops Teams",
  webhookUrl: "https://prod-1.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=secretpart",
  enabled: true,
  createdAt: new Date("2026-06-17T00:00:00Z"),
  updatedAt: new Date("2026-06-17T00:00:00Z"),
};

function fakePrisma(writes: Record<string, unknown>[]): PrismaClient {
  return {
    $queryRaw: async () => [{ ok: 1 }],
    member: {
      findFirst: async (args: { where: { organizationId: string; userId: string } }) => ({
        id: "mem_1",
        role: "developer",
        organizationId: args.where.organizationId,
        userId: args.where.userId,
        organization: { id: args.where.organizationId, name: "Acme", slug: "acme", logo: null, createdAt: new Date() },
      }),
    },
    auditLog: { create: async () => ({}) },
    msTeamsIntegration: {
      findMany: async () => [row],
      findFirst: async (args: { where: { id?: string } }) => (args.where.id === "mt_1" || !args.where.id ? row : null),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        writes.push(data);
        return { ...row, ...data, id: "mt_new" };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        writes.push(data);
        return { ...row, ...data };
      },
    },
  } as unknown as PrismaClient;
}

const dispatcher = { dispatchTest: async () => "del_test" } as unknown as IntegrationDispatcher;

function setup() {
  const writes: Record<string, unknown>[] = [];
  const app = buildServer({
    prisma: fakePrisma(writes),
    getSession: headerGetSession,
    integrationDispatcher: dispatcher,
  });
  return { app, writes };
}

describe("Microsoft Teams integration API", () => {
  it.each(LOOKALIKE.slice(0, 4))("refuses to save the look-alike %s", async (webhookUrl) => {
    const { app, writes } = setup();

    const res = await request(app).post(BASE).set("x-test-user", "u1").send({ name: "Ops", webhookUrl });

    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("refuses to repoint an existing integration at a look-alike", async () => {
    const { app, writes } = setup();

    const res = await request(app)
      .patch(`${BASE}/mt_1`)
      .set("x-test-user", "u1")
      .send({ webhookUrl: "https://evilpowerplatform.com/powerautomate/x" });

    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it.each(GENUINE.slice(0, 6))("saves the genuine %s", async (webhookUrl) => {
    const { app, writes } = setup();

    const res = await request(app).post(BASE).set("x-test-user", "u1").send({ name: "Ops", webhookUrl });

    expect(res.status).toBe(201);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ webhookUrl, organizationId: "org_demo" });
    // The stored URL is a credential and is never echoed back in full.
    expect(JSON.stringify(res.body)).not.toContain("sig=abc");
  });

  it("still lets another field be updated without resending the URL", async () => {
    const { app, writes } = setup();

    const res = await request(app).patch(`${BASE}/mt_1`).set("x-test-user", "u1").send({ enabled: false });

    expect(res.status).toBe(200);
    expect(writes[0]).toMatchObject({ enabled: false });
    expect(writes[0]).not.toHaveProperty("webhookUrl");
  });
});

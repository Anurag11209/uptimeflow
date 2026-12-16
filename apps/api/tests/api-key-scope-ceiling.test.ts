import { describe, expect, it } from "vitest";
import request from "supertest";
import type { PrismaClient } from "@backend-uptime/db";
import { buildServer, headerGetSession } from "./helpers.js";
import type { ApiKeyService, CreateApiKeyInput } from "../src/services/api-key.service.js";

/**
 * Regression: an API key must never carry authority its creator lacks.
 *
 * Before the ceiling, `apiKey:create` was the only check, so a developer (or a
 * narrowly scoped key) could mint a key with "*" and reach owner-only actions
 * such as billing:manage through the API.
 */

const ORG = "org_demo";
const ORG_PATH = `/v1/organizations/${ORG}/api-keys`;

const MINTING_KEY = "uf_minting_key_token"; // apiKey:create + monitor:read
const WILDCARD_KEY = "uf_wildcard_key_token"; // *

function fakeApiKeys(created: CreateApiKeyInput[]): ApiKeyService {
  return {
    verify: async (token) => {
      if (token === MINTING_KEY)
        return { id: "key_1", name: "CI", organizationId: ORG, scopes: ["apiKey:create", "monitor:read"] };
      if (token === WILDCARD_KEY)
        return { id: "key_2", name: "Root", organizationId: ORG, scopes: ["*"] };
      return null;
    },
    list: async () => [],
    create: async (input) => {
      created.push(input);
      return {
        id: "key_new",
        name: input.name,
        prefix: "uf_abcdefgh",
        scopes: input.scopes,
        expiresAt: input.expiresAt ?? null,
        token: "uf_brand_new_plaintext_shown_once",
      };
    },
    revoke: async () => true,
  };
}

function mockPrisma(role: string): PrismaClient {
  const org = { id: ORG, name: "Acme", slug: "acme", logo: null, createdAt: new Date("2026-01-01") };
  return {
    $queryRaw: async () => [{ ok: 1 }],
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) => (where.id === ORG ? org : null),
    },
    member: {
      findFirst: async ({ where }: { where: { organizationId: string; userId: string } }) => ({
        id: "mem_1",
        role,
        organizationId: where.organizationId,
        userId: where.userId,
        organization: org,
      }),
    },
  } as unknown as PrismaClient;
}

function app(role: string, created: CreateApiKeyInput[] = []) {
  return buildServer({
    prisma: mockPrisma(role),
    getSession: headerGetSession,
    services: { apiKeys: fakeApiKeys(created) },
  });
}

describe("API key scope ceiling (session principal)", () => {
  it.each([
    ["developer", ["*"]],
    ["developer", ["billing:manage"]],
    ["developer", ["auditLog:read"]],
    ["developer", ["member:read"]],
    ["developer", ["organization:*"]],
    ["manager", ["*"]],
    ["manager", ["billing:manage"]],
    ["manager", ["member:delete"]],
    ["admin", ["*"]],
    ["admin", ["billing:manage"]],
    ["admin", ["organization:delete"]],
  ])("403s when a %s requests %j and creates nothing", async (role, scopes) => {
    const created: CreateApiKeyInput[] = [];
    const res = await request(app(role, created))
      .post(ORG_PATH)
      .set("x-test-user", "u1")
      .send({ name: "escalate", scopes });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect(created).toEqual([]);
  });

  it("rejects the whole request when only one requested scope exceeds the role", async () => {
    const created: CreateApiKeyInput[] = [];
    const res = await request(app("developer", created))
      .post(ORG_PATH)
      .set("x-test-user", "u1")
      .send({ name: "mixed", scopes: ["monitor:read", "billing:manage"] });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain("billing:manage");
    expect(res.body.error.message).not.toContain("monitor:read");
    expect(created).toEqual([]);
  });

  it("lets a developer grant scopes the role holds, including a resource wildcard", async () => {
    const res = await request(app("developer"))
      .post(ORG_PATH)
      .set("x-test-user", "u1")
      .send({ name: "ops", scopes: ["monitor:*", "statusPage:read", "apiKey:create"] });
    expect(res.status).toBe(201);
    expect(res.body.scopes).toEqual(["monitor:*", "statusPage:read", "apiKey:create"]);
  });

  it("lets an owner grant full access", async () => {
    const res = await request(app("owner"))
      .post(ORG_PATH)
      .set("x-test-user", "u1")
      .send({ name: "root", scopes: ["*"] });
    expect(res.status).toBe(201);
    expect(res.body.scopes).toEqual(["*"]);
  });
});

describe("API key scope ceiling (API key principal)", () => {
  it.each([[["*"]], [["billing:manage"]], [["monitor:create"]], [["apiKey:*"]], [["monitor:*"]]])(
    "403s when a key with apiKey:create + monitor:read mints %j",
    async (scopes) => {
      const created: CreateApiKeyInput[] = [];
      const res = await request(app("owner", created))
        .post(ORG_PATH)
        .set("x-api-key", MINTING_KEY)
        .send({ name: "escalate", scopes });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
      expect(created).toEqual([]);
    },
  );

  it("lets a key mint a key with a subset of its own scopes", async () => {
    const res = await request(app("owner"))
      .post(ORG_PATH)
      .set("x-api-key", MINTING_KEY)
      .send({ name: "reader", scopes: ["monitor:read"] });
    expect(res.status).toBe(201);
    expect(res.body.scopes).toEqual(["monitor:read"]);
  });

  it("lets a wildcard key mint any scope", async () => {
    const res = await request(app("owner"))
      .post(ORG_PATH)
      .set("x-api-key", WILDCARD_KEY)
      .send({ name: "billing bot", scopes: ["billing:manage"] });
    expect(res.status).toBe(201);
  });
});

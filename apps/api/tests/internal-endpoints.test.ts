import request from "supertest";
import { describe, expect, it } from "vitest";
import type { EmailProvider } from "@backend-uptime/notifications";
import type { Env } from "../src/env.js";
import { safeEqual } from "../src/middleware/ops-token.js";
import type { CustomDomainService } from "../src/services/custom-domain.service.js";
import { buildServer, testEnv } from "./helpers.js";

/**
 * Regression: what an unauthenticated caller can reach on the API.
 *
 * The load balancer forwards `/internal/*` and `/metrics` to the API from the
 * internet like any other path, so an endpoint is only as private as its own
 * check. `/internal/email/health` had none: anyone could make the API call the
 * email provider (SES `GetAccount`) on demand and read the provider's raw
 * error text. `/metrics` compared its token with `!==`. The public hostname
 * resolver returned the organization and status-page ids.
 */

const TOKEN = "ops-token-0123456789abcdef-0123456789abcdef";
const production: Env = { ...testEnv, METRICS_TOKEN: TOKEN, isProduction: true };
const development: Env = { ...testEnv, METRICS_TOKEN: undefined };

/** An email provider whose health check fails the way a misconfigured SES does. */
function failingProvider() {
  let calls = 0;
  const provider: EmailProvider = {
    name: "ses",
    sendEmail: async () => ({ messageId: null, provider: "ses" }),
    sendBulkEmail: async () => ({ sent: 0, failed: 0, results: [] }),
    healthCheck: async () => {
      calls += 1;
      return {
        provider: "ses",
        status: "unhealthy",
        region: "us-east-1",
        detail:
          "AccessDeniedException: User: arn:aws:sts::123456789012:assumed-role/uptimeflow-api-task/abc is not authorized to perform: ses:GetAccount",
      };
    },
  };
  return { provider, calls: () => calls };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Credentials that are close to right, or right in the wrong place. */
const WRONG_CREDENTIALS: Record<string, Record<string, string>> = {
  "no header": {},
  "another token": bearer("not-the-token-0123456789abcdef"),
  "the token plus one character": bearer(`${TOKEN}x`),
  "the token minus one character": bearer(TOKEN.slice(0, -1)),
  "a prefix of the token": bearer(TOKEN.slice(0, 8)),
  "an empty bearer": { Authorization: "Bearer " },
  "the token without a scheme": { Authorization: TOKEN },
  "the token under Basic": { Authorization: `Basic ${TOKEN}` },
  "the token in a query-style header": { "X-Metrics-Token": TOKEN },
};

describe("GET /internal/email/health in production", () => {
  it.each(Object.entries(WRONG_CREDENTIALS))("rejects %s", async (_name, headers) => {
    const { provider, calls } = failingProvider();
    const app = buildServer({ env: production, emailProvider: provider });

    const res = await request(app).get("/internal/email/health").set(headers);

    expect(res.status).toBe(401);
    // The provider is not called on behalf of an anonymous caller…
    expect(calls()).toBe(0);
    // …and nothing about the account leaks through the refusal.
    expect(JSON.stringify(res.body)).not.toMatch(/arn:aws|123456789012|ses|us-east-1/i);
  });

  it("answers an operator who presents the token", async () => {
    const { provider, calls } = failingProvider();
    const app = buildServer({ env: production, emailProvider: provider });

    const res = await request(app).get("/internal/email/health").set(bearer(TOKEN));

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ provider: "ses", status: "unhealthy", region: "us-east-1" });
    expect(res.body.detail).toContain("AccessDeniedException");
    expect(calls()).toBe(1);
  });

  it("is refused on the path-only form too", async () => {
    const { provider, calls } = failingProvider();
    const app = buildServer({ env: production, emailProvider: provider });

    for (const path of ["/internal/email/health/", "/internal/email/health?x=1", "/INTERNAL/email/health"]) {
      const res = await request(app).get(path);
      expect(res.status, path).not.toBe(200);
      expect(res.status, path).not.toBe(503);
    }
    expect(calls()).toBe(0);
  });
});

describe("GET /metrics in production", () => {
  it.each(Object.entries(WRONG_CREDENTIALS))("rejects %s", async (_name, headers) => {
    const res = await request(buildServer({ env: production })).get("/metrics").set(headers);

    expect(res.status).toBe(401);
    expect(res.text).not.toContain("# HELP");
  });

  it("serves the registry to a scraper that presents the token", async () => {
    const res = await request(buildServer({ env: production })).get("/metrics").set(bearer(TOKEN));

    expect(res.status).toBe(200);
    expect(res.text).toContain("# HELP");
  });
});

describe("without a token configured (local development)", () => {
  it("leaves both endpoints open", async () => {
    const { provider } = failingProvider();
    const app = buildServer({ env: development, emailProvider: provider });

    expect((await request(app).get("/metrics")).status).toBe(200);
    expect((await request(app).get("/internal/email/health")).status).toBe(503);
  });
});

describe("the health probes stay open", () => {
  it("answers /healthz without credentials in production", async () => {
    const res = await request(buildServer({ env: production })).get("/healthz");
    expect(res.status).toBe(200);
  });
});

describe("token comparison", () => {
  it("accepts only an exact match", () => {
    expect(safeEqual(TOKEN, TOKEN)).toBe(true);
    expect(safeEqual(TOKEN, `${TOKEN}x`)).toBe(false);
    expect(safeEqual(TOKEN, TOKEN.slice(1))).toBe(false);
    expect(safeEqual(TOKEN, TOKEN.toUpperCase())).toBe(false);
    expect(safeEqual("", TOKEN)).toBe(false);
  });
});

describe("the public hostname resolver", () => {
  const customDomains = {
    resolve: async (host: string) =>
      host === "status.acme.com"
        ? { organizationId: "org_secret_id", statusPageId: "page_secret_id", domain: host, slug: "acme" }
        : null,
  } as unknown as CustomDomainService;
  const app = buildServer({ env: production, services: { customDomains } });

  it("returns the slug to render and no internal ids", async () => {
    const res = await request(app).get("/v1/public/status-pages/resolve?host=status.acme.com");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ domain: "status.acme.com", slug: "acme" });
    expect(res.text).not.toContain("org_secret_id");
    expect(res.text).not.toContain("page_secret_id");
  });

  it("answers the TLS authorization check with a bare yes or no", async () => {
    const yes = await request(app).get("/v1/internal/tls/authorize?domain=status.acme.com");
    const no = await request(app).get("/v1/internal/tls/authorize?domain=other.example.com");

    expect(yes.body).toEqual({ authorized: true });
    expect(no.body).toEqual({ authorized: false });
    expect(yes.text + no.text).not.toMatch(/org_secret_id|page_secret_id|acme"/);
  });
});

import request from "supertest";
import { describe, expect, it } from "vitest";
import { createStripeBillingProvider, createStripeClient } from "@backend-uptime/billing";
import { REDACTED, isSecretHeader, scrubHeaders, scrubRequest, scrubUrl } from "../src/log-redaction.js";
import type { ServerDeps } from "../src/server.js";
import { createLogger } from "../src/telemetry.js";
import { buildServer } from "./helpers.js";

/**
 * Regression: the request log recorded credentials.
 *
 *  - `X-API-Key` was logged in full with every API-key request. Only
 *    `Authorization` and `Cookie` were redacted.
 *  - A password-reset link (`/api/auth/reset-password/<token>`) was logged when
 *    it was opened — before the token is used — in the URL, the route
 *    parameters, the message and the `Location` it redirects to.
 *  - Verification tokens, OAuth codes and the `Referer` of the pages those
 *    links lead to were logged the same way.
 *  - A failed Stripe signature logged the error object, to which Stripe
 *    attaches the signature header and the whole request body.
 *
 * These tests run the real logger configuration against a capture stream and
 * assert on exactly what would have been written.
 */

// Recognisable values: none of these may ever appear in a log line.
const API_KEY = "uf_live_3f9c1d7a5b2e4c6d8f0a1b3c5d7e9f1a";
const RESET_TOKEN = "rst_Zk3vQ9pL2mX7aB4cD6eF8gH0jK1";
const VERIFY_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jIn0.c2lnbmF0dXJlLWJ5dGVz";
const OAUTH_CODE = "4-0AeaYSHDk3vQ9pL2mX7aB4cD6eF8gH0";
const OAUTH_STATE = "st_9pL2mX7aB4cD6eF8gH0Zk3vQ";
const SESSION_COOKIE = "better-auth.session_token=ses_5b2e4c6d8f0a1b3c5d7e";
const BEARER_TOKEN = "mtk_7aB4cD6eF8gH0Zk3vQ9pL2mX";
const NEW_PASSWORD = "correct-horse-battery-staple-91";

interface Captured {
  logger: ServerDeps["logger"];
  text: () => string;
  records: () => Record<string, any>[];
}

function capture(): Captured {
  const lines: string[] = [];
  const logger = createLogger(
    { LOG_LEVEL: "info", OTEL_SERVICE_NAME: "api-test" },
    { write: (line: string) => void lines.push(line) },
  );
  return {
    logger,
    text: () => lines.join(""),
    records: () => lines.map((line) => JSON.parse(line) as Record<string, any>),
  };
}

/** The one record the request logger wrote for a request. */
function requestRecord(log: Captured): Record<string, any> {
  const found = log.records().filter((record) => record.req && record.res);
  expect(found).toHaveLength(1);
  return found[0]!;
}

describe("the request log", () => {
  it("does not record an API key sent as X-API-Key", async () => {
    const log = capture();
    const app = buildServer({
      logger: log.logger,
      services: { apiKeys: { verify: async () => null } } as unknown as ServerDeps["services"],
    });

    const res = await request(app).get("/v1/me").set("X-API-Key", API_KEY);

    expect(res.status).toBe(401);
    expect(log.text()).not.toContain(API_KEY);
    expect(requestRecord(log).req.headers["x-api-key"]).toBe(REDACTED);
  });

  it("still does not record a session cookie or a bearer token", async () => {
    const log = capture();
    const app = buildServer({ logger: log.logger });

    await request(app).get("/v1/me").set("Cookie", SESSION_COOKIE).set("Authorization", `Bearer ${BEARER_TOKEN}`);

    expect(log.text()).not.toContain("ses_5b2e4c6d8f0a1b3c5d7e");
    expect(log.text()).not.toContain(BEARER_TOKEN);
    const { headers } = requestRecord(log).req;
    expect(headers.cookie).toBe(REDACTED);
    expect(headers.authorization).toBe(REDACTED);
  });

  it("does not record a password-reset token when the emailed link is opened", async () => {
    const log = capture();
    // What Better Auth answers: a redirect to the web app, carrying the token.
    const app = buildServer({
      logger: log.logger,
      authHandler: async () =>
        new Response(null, {
          status: 302,
          headers: { location: `http://localhost:3000/reset-password?token=${RESET_TOKEN}` },
        }),
    });

    const res = await request(app).get(
      `/api/auth/reset-password/${RESET_TOKEN}?callbackURL=http%3A%2F%2Flocalhost%3A3000%2Freset-password`,
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain(RESET_TOKEN); // the browser still gets it
    expect(log.text()).not.toContain(RESET_TOKEN);

    const record = requestRecord(log);
    expect(record.req.url).toBe(
      `/api/auth/reset-password/${REDACTED}?callbackURL=http%3A%2F%2Flocalhost%3A3000%2Freset-password`,
    );
    expect(record.res.headers.location).toBe(`http://localhost:3000/reset-password?token=${REDACTED}`);
    expect(record.msg).toBe(
      `GET /api/auth/reset-password/${REDACTED}?callbackURL=http%3A%2F%2Flocalhost%3A3000%2Freset-password 302`,
    );
  });

  it("does not record the reset token carried by the Referer of the page that submits it", async () => {
    const log = capture();
    const app = buildServer({ logger: log.logger });

    await request(app)
      .post("/api/auth/reset-password")
      .set("Referer", `http://localhost:3000/reset-password?token=${RESET_TOKEN}`)
      .send({ newPassword: NEW_PASSWORD, token: RESET_TOKEN });

    expect(log.text()).not.toContain(RESET_TOKEN);
    expect(log.text()).not.toContain(NEW_PASSWORD);
    expect(requestRecord(log).req.headers.referer).toBe(`http://localhost:3000/reset-password?token=${REDACTED}`);
  });

  it("does not record an email-verification token", async () => {
    const log = capture();
    const app = buildServer({ logger: log.logger });

    await request(app).get(`/api/auth/verify-email?token=${VERIFY_TOKEN}&callbackURL=%2Fdashboard`);

    expect(log.text()).not.toContain(VERIFY_TOKEN);
    const record = requestRecord(log);
    // The rest of the URL is kept: it is what makes the line useful.
    expect(record.req.url).toBe(`/api/auth/verify-email?token=${REDACTED}&callbackURL=%2Fdashboard`);
    expect(record.req.query).toEqual({ token: REDACTED, callbackURL: "/dashboard" });
  });

  it("does not record an OAuth authorization code or state", async () => {
    const log = capture();
    const app = buildServer({ logger: log.logger });

    await request(app).get(`/api/auth/callback/google?code=${OAUTH_CODE}&state=${OAUTH_STATE}`);

    expect(log.text()).not.toContain(OAUTH_CODE);
    expect(log.text()).not.toContain(OAUTH_STATE);
    expect(requestRecord(log).req.url).toBe(`/api/auth/callback/google?code=${REDACTED}&state=${REDACTED}`);
  });

  it("keeps ordinary filters, including one that happens to be called state", async () => {
    const log = capture();
    const app = buildServer({ logger: log.logger });

    await request(app).get("/v1/organizations/org_1/monitors?state=PAUSED&limit=5");

    const record = requestRecord(log);
    expect(record.req.url).toBe("/v1/organizations/org_1/monitors?state=PAUSED&limit=5");
    expect(record.req.query).toEqual({ state: "PAUSED", limit: "5" });
    expect(record.req.headers["user-agent"]).toBeUndefined(); // supertest sends none
    expect(record.req.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
  });
});

describe("a Stripe webhook that fails signature verification", () => {
  // The real SDK, so the error is the real one. No network: verification is local.
  const provider = createStripeBillingProvider({
    stripe: createStripeClient("sk_test_fixture_not_a_real_key"),
    webhookSecret: "whsec_fixture_not_a_real_secret",
  });
  const SIGNATURE = `t=1700000000,v1=${"ab".repeat(32)}`;
  const CUSTOMER_EMAIL = "billing-contact@customer.example";

  it("logs the reason, not the request body or the signature", async () => {
    const log = capture();
    const app = buildServer({
      logger: log.logger,
      billingProvider: provider,
      services: { billingWebhooks: { handleEvent: async () => "applied" } } as unknown as ServerDeps["services"],
    });
    const body = JSON.stringify({
      id: "evt_fixture",
      type: "customer.subscription.updated",
      data: { object: { customer_email: CUSTOMER_EMAIL, filler: "f".repeat(50_000) } },
    });

    const res = await request(app)
      .post("/v1/billing/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("Stripe-Signature", SIGNATURE)
      .send(body);

    expect(res.status).toBe(400);
    expect(log.text()).not.toContain(CUSTOMER_EMAIL);
    expect(log.text()).not.toContain(SIGNATURE);
    expect(log.text()).not.toContain("f".repeat(100));
    // An unauthenticated caller cannot make the log grow with their request.
    expect(log.text().length).toBeLessThan(3000);

    const failure = log.records().find((record) => /signature verification failed/.test(record.msg));
    expect(failure).toMatchObject({ level: "warn", bodyBytes: Buffer.byteLength(body) });
    expect(failure!.reason).toMatch(/signature/i);
    expect(failure!.err).toBeUndefined();
  });
});

describe("scrubUrl", () => {
  it("replaces the reset token in the path, wherever the route is mounted", () => {
    expect(scrubUrl(`/api/auth/reset-password/${RESET_TOKEN}`)).toBe(`/api/auth/reset-password/${REDACTED}`);
    expect(scrubUrl(`/reset-password/${RESET_TOKEN}?callbackURL=%2Fx`)).toBe(
      `/reset-password/${REDACTED}?callbackURL=%2Fx`,
    );
    expect(scrubUrl(`https://app.example.com/api/auth/reset-password/${RESET_TOKEN}`)).toBe(
      `https://app.example.com/api/auth/reset-password/${REDACTED}`,
    );
    // The form endpoint has no token in its path and is left alone.
    expect(scrubUrl("/api/auth/reset-password")).toBe("/api/auth/reset-password");
  });

  it("replaces credential parameters and keeps the others", () => {
    expect(scrubUrl("/x?token=abc&page=2")).toBe(`/x?token=${REDACTED}&page=2`);
    expect(scrubUrl("/x?page=2&access_token=abc#frag")).toBe(`/x?page=2&access_token=${REDACTED}#frag`);
    expect(scrubUrl("/x?Token=abc")).toBe(`/x?Token=${REDACTED}`);
    expect(scrubUrl("/x?%74oken=abc")).toBe(`/x?%74oken=${REDACTED}`);
    expect(scrubUrl("/x?token=a&token=b")).toBe(`/x?token=${REDACTED}&token=${REDACTED}`);
    expect(scrubUrl("https://app.example.com/verify?token=abc")).toBe(
      `https://app.example.com/verify?token=${REDACTED}`,
    );
  });

  it("treats code and state as credentials only in the sign-in flows", () => {
    expect(scrubUrl("/api/auth/callback/github?code=c&state=s")).toBe(
      `/api/auth/callback/github?code=${REDACTED}&state=${REDACTED}`,
    );
    expect(scrubUrl("/v1/organizations/o/monitors?state=ACTIVE")).toBe("/v1/organizations/o/monitors?state=ACTIVE");
    expect(scrubUrl("/v1/things?code=E42")).toBe("/v1/things?code=E42");
  });

  it("leaves URLs without credentials exactly as they were", () => {
    for (const url of ["/", "/healthz", "/v1/me?", "/v1/a?flag", "/v1/a?x=1&y=%zz", "", "/v1/a#top"]) {
      expect(scrubUrl(url)).toBe(url);
    }
  });
});

describe("scrubHeaders", () => {
  it("replaces credentials by name and by shape, in any letter case", () => {
    const safe = scrubHeaders({
      authorization: "Bearer x",
      cookie: "a=b",
      "x-api-key": API_KEY,
      "X-Api-Key": API_KEY,
      "stripe-signature": "t=1,v1=aa",
      "x-csrf-token": "csrf",
      "x-hub-signature": "sha1=aa",
      "x-webhook-secret": "s",
      "set-cookie": ["a=b; HttpOnly"],
    });

    expect(Object.values(safe).every((value) => value === REDACTED)).toBe(true);
    expect(JSON.stringify(safe)).not.toContain(API_KEY);
  });

  it("keeps the headers that are not credentials", () => {
    const headers = {
      host: "api.example.com",
      "user-agent": "curl/8",
      "x-forwarded-for": "203.0.113.7",
      "content-length": "12",
      "idempotency-key": "op-17",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "x-request-id": "req_1",
    };

    expect(scrubHeaders(headers)).toEqual(headers);
    expect(isSecretHeader("X-API-KEY")).toBe(true);
    expect(isSecretHeader("x-apikey")).toBe(true);
    expect(isSecretHeader("accept")).toBe(false);
  });

  it("does not modify the object it is given", () => {
    const headers = { "x-api-key": API_KEY, referer: `https://a.example/r?token=${RESET_TOKEN}` };

    scrubHeaders(headers);

    expect(headers["x-api-key"]).toBe(API_KEY);
    expect(headers.referer).toContain(RESET_TOKEN);
  });
});

describe("scrubRequest", () => {
  it("replaces the token in wildcard route parameters and named ones", () => {
    const safe = scrubRequest({
      id: "req_1",
      method: "GET",
      url: `/api/auth/reset-password/${RESET_TOKEN}`,
      params: { any: ["reset-password", RESET_TOKEN], token: VERIFY_TOKEN, slug: "acme" },
      query: { token: VERIFY_TOKEN, code: OAUTH_CODE, page: "1" },
      headers: { "x-api-key": API_KEY },
      remoteAddress: "127.0.0.1",
      remotePort: 5000,
    });

    const text = JSON.stringify(safe);
    for (const secret of [RESET_TOKEN, VERIFY_TOKEN, OAUTH_CODE, API_KEY]) expect(text).not.toContain(secret);
    expect(safe).toMatchObject({
      id: "req_1",
      method: "GET",
      params: { any: ["reset-password", REDACTED], token: REDACTED, slug: "acme" },
      query: { token: REDACTED, code: REDACTED, page: "1" },
      remoteAddress: "127.0.0.1",
      remotePort: 5000,
    });
  });
});

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { billingProviderFromEnv } from "../src/billing-provider.js";
import { EXTERNAL_SECRET_KEYS, isPlaceholderSecret, parseEnv } from "../src/env.js";
import { STRIPE_WEBHOOK_PATH } from "../src/routes/billing/webhooks.js";
import type { BillingWebhookService } from "../src/services/billing-webhook.service.js";
import { buildServer } from "./helpers.js";

/**
 * Regression: Terraform seeds every externally managed secret with the literal
 * "CHANGE_ME" and the task definition injects it as-is. The API used to read
 * that as real configuration, so a freshly provisioned environment verified
 * Stripe webhooks against a string anyone can read in the repository — a
 * forged `customer.subscription.updated` could put any organization on a paid
 * plan, or cancel one.
 */

const PLACEHOLDER = "CHANGE_ME";
const REAL_WEBHOOK_SECRET = "whsec_" + "k9".repeat(16);
const REAL_SECRET_KEY = "sk_test_" + "a1".repeat(12);

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  BETTER_AUTH_SECRET: "x".repeat(32),
};

/** The header Stripe sends — and what anyone who knows the secret can compute. */
function stripeSignature(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

const forgedUpgrade = JSON.stringify({
  id: "evt_forged",
  object: "event",
  type: "customer.subscription.updated",
  data: {
    object: {
      id: "sub_forged",
      object: "subscription",
      status: "active",
      customer: "cus_forged",
      metadata: { organizationId: "org_attacker" },
      items: { data: [{ price: { id: "price_business" }, quantity: 1 }] },
    },
  },
});

function serverFor(source: Record<string, string>) {
  const handleEvent = vi.fn(async () => "applied" as const);
  const app = buildServer({
    billingProvider: billingProviderFromEnv(parseEnv(source)),
    services: { billingWebhooks: { handleEvent } as unknown as BillingWebhookService },
  });
  return { app, handleEvent };
}

function postWebhook(app: ReturnType<typeof buildServer>, payload: string, secret: string) {
  return request(app)
    .post(STRIPE_WEBHOOK_PATH)
    .set("Content-Type", "application/json")
    .set("stripe-signature", stripeSignature(payload, secret))
    .send(payload);
}

/** parseEnv exits the process on invalid configuration; capture that instead. */
function rejectionOf(source: Record<string, string>): string {
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => parseEnv(source)).toThrow("exit 1");
    return String(error.mock.calls[0]?.[0] ?? "");
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
}

describe("Stripe webhook in a freshly provisioned environment", () => {
  const provisioned = {
    ...base,
    STRIPE_SECRET_KEY: PLACEHOLDER,
    STRIPE_PUBLISHABLE_KEY: PLACEHOLDER,
    STRIPE_WEBHOOK_SECRET: PLACEHOLDER,
  };

  it("does not process an event signed with the placeholder", async () => {
    const { app, handleEvent } = serverFor(provisioned);
    const res = await postWebhook(app, forgedUpgrade, PLACEHOLDER);

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("service_unavailable");
    expect(handleEvent).not.toHaveBeenCalled();
  });

  it("treats billing as not configured", () => {
    const env = parseEnv(provisioned);
    expect(env.billingEnabled).toBe(false);
    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.STRIPE_WEBHOOK_SECRET).toBeUndefined();
    expect(env.STRIPE_PUBLISHABLE_KEY).toBeUndefined();
    expect(billingProviderFromEnv(env)).toBeUndefined();
  });

  // Control: the signature helper produces headers the real Stripe verifier
  // accepts, so the 503 above is the fix and not a malformed test request.
  it("still verifies genuine events once real secrets are stored", async () => {
    const { app, handleEvent } = serverFor({
      ...base,
      STRIPE_SECRET_KEY: REAL_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: REAL_WEBHOOK_SECRET,
    });

    const genuine = await postWebhook(app, forgedUpgrade, REAL_WEBHOOK_SECRET);
    expect(genuine.status).toBe(200);
    expect(handleEvent).toHaveBeenCalledTimes(1);

    const forged = await postWebhook(app, forgedUpgrade, PLACEHOLDER);
    expect(forged.status).toBe(400);
    expect(handleEvent).toHaveBeenCalledTimes(1);
  });
});

describe("placeholder secrets are read as not set", () => {
  it.each(["CHANGE_ME", "change_me", "ChangeMe", "CHANGE-ME", "  CHANGE_ME\n"])(
    "recognises %j",
    (value) => {
      expect(isPlaceholderSecret(value)).toBe(true);
    },
  );

  it.each(["", "whsec_change_me_please_0123456789", "sk_test_CHANGE_ME", "changed", "me"])(
    "does not mistake %j for the placeholder",
    (value) => {
      expect(isPlaceholderSecret(value)).toBe(false);
    },
  );

  it("boots with every external secret still on its Terraform placeholder", () => {
    const source: Record<string, string> = { ...base };
    for (const key of EXTERNAL_SECRET_KEYS) source[key] = PLACEHOLDER;

    const env = parseEnv(source);
    for (const key of EXTERNAL_SECRET_KEYS) expect(env[key]).toBeUndefined();
    expect(env.billingEnabled).toBe(false);
    expect(env.ignoredPlaceholderSecrets).toEqual([...EXTERNAL_SECRET_KEYS]);
  });

  it("reports nothing ignored when the secrets are real or absent", () => {
    expect(parseEnv(base).ignoredPlaceholderSecrets).toEqual([]);
    const env = parseEnv({
      ...base,
      STRIPE_SECRET_KEY: REAL_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: REAL_WEBHOOK_SECRET,
      GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
      GITHUB_CLIENT_SECRET: "0123456789abcdef0123456789abcdef01234567",
    });
    expect(env.ignoredPlaceholderSecrets).toEqual([]);
    expect(env.billingEnabled).toBe(true);
    expect(env.GITHUB_CLIENT_ID).toBe("Iv1.0123456789abcdef");
  });

  it("reads empty values as not set", () => {
    const env = parseEnv({ ...base, STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "  " });
    expect(env.billingEnabled).toBe(false);
    expect(env.ignoredPlaceholderSecrets).toEqual([]);
  });

  it("matches the literal Terraform actually seeds", () => {
    const tf = readFileSync(
      fileURLToPath(
        new URL("../../../infra/terraform/modules/secrets/main.tf", import.meta.url),
      ),
      "utf8",
    );
    const literals = [...tf.matchAll(/secret_string\s*=\s*"([^"]*)"/g)].map((m) => m[1]!);
    expect(literals.length).toBeGreaterThan(0);
    for (const literal of literals) expect(isPlaceholderSecret(literal)).toBe(true);
  });
});

describe("half-configured and malformed Stripe secrets fail at boot", () => {
  it("refuses a real API key paired with a placeholder webhook secret", () => {
    const message = rejectionOf({
      ...base,
      STRIPE_SECRET_KEY: REAL_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: PLACEHOLDER,
    });
    expect(message).toContain("STRIPE_WEBHOOK_SECRET");
  });

  it.each([
    ["a made-up string", "supersecret-webhook-value"],
    ["a short whsec_ value", "whsec_test"],
    ["an API key pasted into the wrong secret", REAL_SECRET_KEY],
    ["a value with whitespace", "whsec_0123456789 abcdef0123"],
  ])("refuses %s as the webhook secret", (_label, value) => {
    const message = rejectionOf({
      ...base,
      STRIPE_SECRET_KEY: REAL_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: value,
    });
    expect(message).toContain("STRIPE_WEBHOOK_SECRET");
    expect(message).toContain("whsec_");
    // The rejected value itself must not be echoed into the logs.
    expect(message).not.toContain(value);
  });

  it("refuses an OAuth client id whose secret is still the placeholder", () => {
    const message = rejectionOf({
      ...base,
      GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
      GITHUB_CLIENT_SECRET: PLACEHOLDER,
    });
    expect(message).toContain("GITHUB_CLIENT_SECRET");
  });
});

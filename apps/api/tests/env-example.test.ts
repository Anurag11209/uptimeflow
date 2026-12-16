import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv as parseDotenv } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../src/env.js";

/**
 * Regression (#33): the README says to `cp .env.example .env` and run the
 * API, but the example ships optional settings blank (`METRICS_TOKEN=`), which
 * `--env-file` reads as an empty string. `.optional()` only accepts a MISSING
 * key, so `""` went on to `.min(16)` / `.url()` and the API exited at boot.
 */
const example = parseDotenv(
  readFileSync(fileURLToPath(new URL("../../../.env.example", import.meta.url)), "utf8"),
) as Record<string, string>;

const METRICS_TOKEN = "m".repeat(32);
const production = { ...example, NODE_ENV: "production", METRICS_TOKEN };

/** Parses `source`, expects the API to refuse it, and returns what it printed. */
function rejected(source: Record<string, string | undefined>): string {
  const printed: string[] = [];
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  const error = vi.spyOn(console, "error").mockImplementation((message: unknown) => {
    printed.push(String(message));
  });
  try {
    expect(() => parseEnv(source)).toThrow("exit 1");
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
  return printed.join("\n");
}

describe("API env from a verbatim .env.example", () => {
  it("covers blank values (guards that this test still exercises them)", () => {
    for (const key of [
      "METRICS_TOKEN",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "TRUSTED_PROXY_HOPS",
      "STRIPE_SECRET_KEY",
    ]) {
      expect(example[key], key).toBe("");
    }
  });

  it("boots, reading every blank optional setting as unset", () => {
    const env = parseEnv(example);

    expect(env.NODE_ENV).toBe("development");
    expect(env.METRICS_TOKEN).toBeUndefined();
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(env.OTEL_SERVICE_NAME).toBe("backend-uptime-api");
    expect(env.TRUSTED_PROXY_HOPS).toBeUndefined();
    expect(env.trustedProxyHops).toBe(0);
    expect(env.CORS_ORIGINS).toBeUndefined();
    expect(env.corsOrigins).toEqual([example.WEB_URL]);
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.billingEnabled).toBe(false);
  });

  it("keeps the one-hop production default when TRUSTED_PROXY_HOPS is blank", () => {
    // z.coerce.number() reads "" as 0, which silently dropped the default.
    expect(parseEnv(production).trustedProxyHops).toBe(1);
    expect(parseEnv({ ...production, TRUSTED_PROXY_HOPS: "0" }).trustedProxyHops).toBe(0);
  });
});

describe("production validation is unchanged", () => {
  it("still requires METRICS_TOKEN when it is blank or whitespace", () => {
    for (const blank of ["", "   "]) {
      expect(rejected({ ...production, METRICS_TOKEN: blank })).toContain(
        "METRICS_TOKEN: Required in production",
      );
    }
  });

  it("still rejects a METRICS_TOKEN that is too short", () => {
    expect(rejected({ ...production, METRICS_TOKEN: "short" })).toMatch(
      /METRICS_TOKEN: .*at least 16/,
    );
  });

  it("still rejects a malformed OTEL endpoint", () => {
    expect(rejected({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "not a url" })).toContain(
      "OTEL_EXPORTER_OTLP_ENDPOINT: Invalid url",
    );
  });

  it.each(["DATABASE_URL", "BETTER_AUTH_SECRET", "REDIS_URL", "BETTER_AUTH_URL", "WEB_URL"])(
    "still rejects a blank %s",
    (key) => {
      expect(rejected({ ...production, [key]: "" })).toContain(`${key}:`);
    },
  );

  it("boots once the production-only settings are supplied", () => {
    const env = parseEnv(production);
    expect(env.isProduction).toBe(true);
    expect(env.METRICS_TOKEN).toBe(METRICS_TOKEN);
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv as parseDotenv } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../src/env.js";

describe("worker env", () => {
  it("applies local-dev defaults", () => {
    const env = parseEnv({});
    expect(env.EMAIL_PROVIDER).toBe("smtp");
    expect(env.SMTP_URL).toBe("smtp://localhost:1025");
    expect(env.WORKER_CONCURRENCY).toBe(10);
  });

  it("exits when resend is selected without an api key", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => parseEnv({ EMAIL_PROVIDER: "resend" })).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);

    exit.mockRestore();
    error.mockRestore();
  });

  it("coerces numeric concurrency from strings", () => {
    const env = parseEnv({ WORKER_CONCURRENCY: "25" });
    expect(env.WORKER_CONCURRENCY).toBe(25);
  });

  // Regression (#33): .env.example ships these blank and `--env-file` reads
  // `KEY=` as "" — which must mean "unset", not an empty service name or key.
  it("reads blank optional settings from a verbatim .env.example as unset", () => {
    const example = parseDotenv(
      readFileSync(fileURLToPath(new URL("../../../.env.example", import.meta.url)), "utf8"),
    ) as Record<string, string>;
    expect(example.AWS_ACCESS_KEY_ID).toBe("");

    const env = parseEnv(example);
    expect(env.OTEL_SERVICE_NAME).toBe("backend-uptime-worker");
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBe(example.DATABASE_URL);
  });

  it("still exits when resend is selected and its api key is blank", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => parseEnv({ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "" })).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);

    exit.mockRestore();
    error.mockRestore();
  });
});

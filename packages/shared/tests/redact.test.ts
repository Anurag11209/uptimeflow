import { describe, it, expect } from "vitest";
import { redactSecrets, redactAndTruncate } from "../src/redact.js";

/**
 * These errors end up in `NotificationDelivery.lastError`, which the dashboard
 * renders verbatim to anyone with read access to the org — including roles that
 * cannot see the channel's config. For webhook providers the URL path *is* the
 * credential, so "show the provider's real error" and "don't leak the secret"
 * have to hold at the same time.
 */
describe("redactSecrets", () => {
  it("keeps the host but drops a webhook URL's secret path", () => {
    const out = redactSecrets(
      "POST https://hooks.slack.com/services/T0001/B0002/abcdefghijklmnop failed with 404",
    );
    expect(out).toContain("https://hooks.slack.com/[redacted]");
    expect(out).not.toContain("T0001");
    expect(out).not.toContain("abcdefghijklmnop");
    // The actionable part survives.
    expect(out).toContain("404");
  });

  it("strips credentials from an SMTP URL", () => {
    const out = redactSecrets("connect failed: smtp://alerts:s3cr3t-pass@mail.example.com:587");
    expect(out).not.toContain("s3cr3t-pass");
    expect(out).toContain("[redacted]");
    expect(out).toContain("mail.example.com");
  });

  it("redacts a Telegram bot token", () => {
    const out = redactSecrets("Unauthorized for bot 123456789:AAHfake_token_value_abcdefghij");
    expect(out).not.toContain("AAHfake_token_value_abcdefghij");
    expect(out).toContain("[redacted]");
  });

  it("redacts bearer tokens and key=value credentials", () => {
    expect(redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")).not.toContain(
      "eyJhbGciOiJIUzI1NiJ9",
    );
    expect(redactSecrets("rejected (token=abc123def456)")).not.toContain("abc123def456");
    expect(redactSecrets("bad signature=deadbeefcafe")).not.toContain("deadbeefcafe");
  });

  it("redacts an AWS access key id", () => {
    expect(redactSecrets("denied for AKIAIOSFODNN7EXAMPLE")).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("leaves an error with no credentials readable", () => {
    // Over-redaction would make the feature useless: the operator has to be
    // able to tell a refused connection from a rejected address.
    const message = "connect ECONNREFUSED 127.0.0.1:1025";
    expect(redactSecrets(message)).toBe(message);
    const ses = "MessageRejected: Email address is not verified in region us-east-1";
    expect(redactSecrets(ses)).toBe(ses);
  });

  it("is idempotent", () => {
    const once = redactSecrets("https://hooks.slack.com/services/T/B/secret");
    expect(redactSecrets(once)).toBe(once);
  });

  it("handles empty input", () => {
    expect(redactSecrets("")).toBe("");
  });

  it("truncates to the column bound after redacting", () => {
    const out = redactAndTruncate("x".repeat(900), 100);
    expect(out).toHaveLength(100);
    expect(out.endsWith("…")).toBe(true);
  });
});

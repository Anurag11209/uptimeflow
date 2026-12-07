/**
 * Strip credentials out of a provider error before it reaches a customer.
 *
 * Alert-channel errors are the one place provider secrets routinely surface:
 * a Slack/Discord/Telegram webhook URL *is* the credential, an SMTP URL can
 * carry `user:pass@`, and SES/Telegram errors sometimes echo the token back.
 * Those strings land in `NotificationDelivery.lastError`, which the dashboard
 * shows verbatim — so a revoked webhook would otherwise leak a working one to
 * anyone with read access to the org, including roles that cannot see the
 * channel's config.
 *
 * The goal is a message an operator can still act on. Scheme and host survive
 * (that is what identifies the provider and the failure), status codes and
 * error classes survive; only the opaque secret-bearing parts are replaced.
 */
const REDACTED = "[redacted]";

/** Keys whose value is a credential whenever they appear as `key=value`. */
const SECRET_KEYS = "token|key|secret|password|passwd|signature|sig|auth|apikey|api_key";

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;

  // `smtp://user:pass@host` → `smtp://[redacted]@host`. Runs first so the
  // URL rule below cannot mistake userinfo for a hostname.
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`);

  // Drop the path and query of every URL, keeping scheme + host. For webhook
  // providers the path is the entire secret, so this is the important one.
  out = out.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#]+)([/?#][^\s]*)?/gi,
    (_match, origin: string, rest?: string) =>
      rest && rest !== "/" ? `${origin}/${REDACTED}` : origin,
  );

  // `token=abc`, `secret: abc` — explicit credential-bearing pairs.
  out = out.replace(new RegExp(`\\b(${SECRET_KEYS})\\s*[=:]\\s*\\S+`, "gi"), `$1=${REDACTED}`);

  // `Authorization: Bearer …` / `Basic …`
  out = out.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);

  // Telegram bot tokens: `123456789:AA…`. TelegramNotifier already scrubs its
  // own errors; this covers tokens arriving by any other route.
  out = out.replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, REDACTED);

  // AWS access key ids.
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED);

  return out;
}

/** Redact, then bound the length for a `lastError` column. */
export function redactAndTruncate(input: string, max = 500): string {
  const redacted = redactSecrets(input);
  return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted;
}

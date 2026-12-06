import type { PrismaClient } from "@backend-uptime/db";
import { WebhookNotifier, type FetchLike } from "@backend-uptime/notifications";
import type { AlertTransport } from "./transports.js";
import { resolveIntegration, toAlertEvent, type IntegrationFinder } from "./integration-channel.js";

/**
 * WEBHOOK alert-channel transport.
 *
 * Replaces a transport that could never deliver a channel created in the UI.
 * The form stores `{ integrationId }` pointing at a WebhookIntegration row
 * (apps/web/lib/alert-channels.ts `configKeyFor` falls through to
 * `integrationId`, and the ids come from `/integrations/webhooks`), but the old
 * transport read `config.url` and threw "webhook channel is missing a url" on
 * every send — a FAILED delivery, five retries, and nobody paged. Because
 * WEBHOOK had no test path either, the only way to discover this was a real
 * outage.
 *
 * Dashboard-created channels are now resolved the same way SLACK and DISCORD
 * are, through `resolveIntegration` so the lookup is tenant-scoped, and
 * delivered through the signing `WebhookNotifier` that backs the org-level
 * Integrations path.
 *
 * Two wire formats, deliberately:
 *
 *  - `{ integrationId }` (the dashboard) gets the signed event envelope, so an
 *    incident looks identical whether it arrived via an alert channel or an
 *    org integration, and the receiver can verify the HMAC.
 *  - `{ url }` (legacy, API-created) keeps the byte-for-byte body this
 *    transport sent before: `JSON.stringify(payload)`, no signature headers.
 *    Those channels were the only WEBHOOK channels that ever delivered, their
 *    receivers were built against that shape, and they carry no secret to sign
 *    with. Unifying the format would have broken working receivers to tidy up
 *    a contract — the wrong trade.
 *
 * Both go through `postRaw`, so URL validation, connect-time IP pinning, the
 * no-redirect rule and the timeout are shared rather than reimplemented.
 */

// Local copy rather than an import: `slack.ts` owns the canonical one but does
// not export it, and that module is deliberately left unchurned
// (see integration-channel.ts).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SELECT = { endpoint: true, secret: true } as const;

interface WebhookRow {
  endpoint: string;
  secret: string | null;
}

export interface WebhookAlertTransportDeps {
  prisma: PrismaClient;
  /** Public app origin used to build the incident deep link. */
  webUrl: string;
  /** Injected in tests; defaults to the notifier's own hardened HTTP path. */
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export type WebhookChannelConfig =
  | { kind: "inline"; url: string }
  | { kind: "integration"; integrationId: string };

/**
 * Shape-check a WEBHOOK channel config, accepting both shapes in the wild.
 *
 * `{ integrationId }` is what the UI writes. `{ url }` is what the previous
 * transport required, so a channel created directly against the API may carry
 * it — those deliver today and must keep delivering, hence the inline branch
 * rather than a migration. New channels should use an integration: the
 * credential then lives in one table and is rotated in one place.
 *
 * Thrown messages are safe to show an operator.
 */
export function parseWebhookChannelConfig(config: unknown): WebhookChannelConfig {
  const raw = (config ?? {}) as { url?: unknown; integrationId?: unknown };

  if (typeof raw.url === "string" && raw.url.trim().length > 0) {
    return { kind: "inline", url: raw.url.trim() };
  }

  const integrationId = raw.integrationId;
  if (typeof integrationId === "string" && UUID_RE.test(integrationId)) {
    return { kind: "integration", integrationId };
  }
  if (typeof integrationId === "string" && integrationId.trim().length > 0) {
    throw new Error("Webhook channel config integrationId is not a valid id.");
  }
  throw new Error(
    "Webhook channel config must include an integrationId referencing a webhook integration.",
  );
}

/**
 * Where to POST, and which wire format to use.
 *
 * The discriminant is carried through rather than collapsed to an endpoint,
 * because the two kinds send different bodies — flattening them is how the
 * legacy contract would get broken by accident later.
 */
export type WebhookTarget =
  | { kind: "inline"; endpoint: string }
  | { kind: "integration"; endpoint: string; secret: string };

/**
 * Resolve a channel config to its delivery target. Integration lookups are
 * always scoped by `organizationId`: the id arrives from tenant-supplied
 * config, so an unscoped read would let one org deliver through another org's
 * endpoint.
 */
export async function resolveWebhookTarget(
  prisma: PrismaClient,
  organizationId: string,
  config: unknown,
): Promise<WebhookTarget> {
  const parsed = parseWebhookChannelConfig(config);
  if (parsed.kind === "inline") return { kind: "inline", endpoint: parsed.url };

  const row = await resolveIntegration<WebhookRow>(
    prisma.webhookIntegration as unknown as IntegrationFinder<WebhookRow>,
    organizationId,
    config,
    SELECT,
    "webhook",
  );
  // An integration saved without a secret signs over an empty key, which the
  // receiver cannot meaningfully verify. Mirrors the Integrations path rather
  // than silently varying the contract.
  return { kind: "integration", endpoint: row.endpoint, secret: row.secret ?? "" };
}

export function webhookAlertTransport(deps: WebhookAlertTransportDeps): AlertTransport {
  const webUrl = deps.webUrl.replace(/\/$/, "");

  const httpOptions = { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs };

  return async (channel, payload) => {
    const target = await resolveWebhookTarget(
      deps.prisma,
      channel.organizationId,
      channel.config,
    );

    const result =
      target.kind === "inline"
        ? // Byte-for-byte what this transport sent before the integration path
          // existed: the raw AlertPayload, no signature headers.
          await WebhookNotifier.sendRaw(target.endpoint, JSON.stringify(payload), httpOptions)
        : await WebhookNotifier.send(
            target.endpoint,
            target.secret,
            toAlertEvent(payload, webUrl),
            httpOptions,
          );

    if (!result.ok) {
      const detail = result.error ?? "unknown error";
      // status 0 means no HTTP response at all — an SSRF rejection, a DNS
      // failure, or a timeout. Reporting that as "responded 0" (which the
      // sibling transports do) sends the operator looking for a server problem
      // that does not exist.
      throw new Error(
        result.status === 0
          ? `Webhook endpoint could not be reached: ${detail}`
          : `Webhook endpoint responded ${result.status}: ${detail}`,
      );
    }
    // Receivers that send x-message-id get it recorded on the delivery row, so
    // an operator can correlate our record with theirs. Most send nothing.
    return { providerMessageId: result.messageId ?? null };
  };
}

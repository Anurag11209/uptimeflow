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
 * Now resolved the same way SLACK and DISCORD are, through `resolveIntegration`
 * so the lookup is tenant-scoped, and delivered through the same signing
 * `WebhookNotifier` that backs the org-level Integrations path. One payload
 * contract and one signature scheme for both ways a webhook can be wired up.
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
 * Resolve a channel config to the endpoint to POST to and the secret to sign
 * with. Integration lookups are always scoped by `organizationId`: the id
 * arrives from tenant-supplied config, so an unscoped read would let one org
 * deliver through another org's endpoint.
 */
export async function resolveWebhookTarget(
  prisma: PrismaClient,
  organizationId: string,
  config: unknown,
): Promise<{ endpoint: string; secret: string }> {
  const parsed = parseWebhookChannelConfig(config);

  // An inline endpoint carries no secret, so the signature is computed over an
  // empty key and cannot be meaningfully verified. Same as the Integrations
  // path does for an integration saved without one — flagged here rather than
  // silently varying the contract.
  if (parsed.kind === "inline") return { endpoint: parsed.url, secret: "" };

  const row = await resolveIntegration<WebhookRow>(
    prisma.webhookIntegration as unknown as IntegrationFinder<WebhookRow>,
    organizationId,
    config,
    SELECT,
    "webhook",
  );
  return { endpoint: row.endpoint, secret: row.secret ?? "" };
}

export function webhookAlertTransport(deps: WebhookAlertTransportDeps): AlertTransport {
  const webUrl = deps.webUrl.replace(/\/$/, "");

  return async (channel, payload) => {
    const { endpoint, secret } = await resolveWebhookTarget(
      deps.prisma,
      channel.organizationId,
      channel.config,
    );

    // postRaw validates the URL and pins the resolved IP at connect time, so
    // the SSRF guard the old hand-rolled request applied is preserved — and the
    // DNS-rebinding fix lives there rather than being duplicated here.
    const result = await WebhookNotifier.send(endpoint, secret, toAlertEvent(payload, webUrl), {
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
    });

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
    // Customer endpoints return no message id we can rely on.
    return { providerMessageId: null };
  };
}

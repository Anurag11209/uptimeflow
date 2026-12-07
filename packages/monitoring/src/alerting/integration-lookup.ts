/**
 * Resolving an integration-backed alert channel to the integration row it
 * delivers through. ONE implementation, for all five providers.
 *
 * This lived in two copies — a generic one in `integration-channel.ts` and
 * Slack's own in `slack.ts` — which is how `enabled` came to be honoured by
 * neither. The same duplication previously let the recovery-wording bug survive
 * in five transports at once, so the copies are collapsed here rather than
 * patched in parallel. It is its own module because `integration-channel.ts`
 * imported the config parser FROM `slack.ts`, so Slack could not import the
 * resolver back without a cycle.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Shape-check an integration-backed channel's config.
 *
 * Thrown messages are safe to show an operator. Provider-neutral wording: this
 * is shared by all five providers, and it previously named Slack in the message
 * a misconfigured Discord or Teams channel produced.
 */
export function parseIntegrationChannelConfig(config: unknown): { integrationId: string } {
  const integrationId = (config as { integrationId?: unknown } | null | undefined)?.integrationId;
  if (typeof integrationId !== "string" || integrationId.trim().length === 0) {
    throw new Error("Channel config must include an integrationId.");
  }
  if (!UUID_RE.test(integrationId)) {
    throw new Error("Channel config integrationId is not a valid id.");
  }
  return { integrationId };
}

/**
 * The subset of a Prisma integration delegate these transports need. Declared
 * structurally so each transport can pass its own delegate
 * (`prisma.discordIntegration`, `prisma.telegramIntegration`, …) without the
 * shared helper depending on any one of them.
 */
export interface IntegrationFinder<TRow> {
  findFirst(args: {
    where: { id: string; organizationId: string; deletedAt: null };
    select: Record<string, true>;
  }): Promise<(TRow & { enabled?: boolean }) | null>;
}

/**
 * Resolve a channel's `{ integrationId }` config to its integration row.
 *
 * Scoped by `organizationId` and `deletedAt: null`: the id arrives from
 * tenant-supplied config, so an unscoped read would let one org deliver through
 * another org's credential.
 *
 * A DISABLED integration does not deliver. The org-wide event fan-out has
 * always filtered `enabled: true` (`integrations/dispatcher.ts` targetsFor),
 * but this path did not — so disabling an integration stopped the org feed
 * while alert channels bound to it kept sending through the credential the
 * operator had just switched off. The dashboard offers one flat "Disabled"
 * badge, not "unsubscribed", so that is not a distinction an operator could
 * have known to expect; and when the reason for disabling is a leaked webhook
 * URL or a decommissioned workspace, "mostly off" is the wrong answer.
 *
 * Refusing here surfaces as a FAILED delivery carrying the message below,
 * rather than a silent drop — and pressing "Send test" reproduces it on demand.
 */
export async function resolveIntegration<TRow>(
  finder: IntegrationFinder<TRow>,
  organizationId: string,
  config: unknown,
  select: Record<string, true>,
  providerLabel: string,
): Promise<TRow> {
  const { integrationId } = parseIntegrationChannelConfig(config);
  const row = await finder.findFirst({
    where: { id: integrationId, organizationId, deletedAt: null },
    // `enabled` is always selected, whatever the caller asked for: the check
    // below is not optional, and the two failures need different messages.
    select: { ...select, enabled: true },
  });
  if (!row) {
    throw new Error(`The ${providerLabel} integration for this channel no longer exists.`);
  }
  // `=== false`, not falsy: a delegate that somehow did not return the column
  // leaves this undefined, and an alerting path should fail toward delivering.
  if (row.enabled === false) {
    throw new Error(
      `The ${providerLabel} integration for this channel is disabled. ` +
        `Re-enable it under Settings → Integrations, or point this channel at a different integration.`,
    );
  }
  return row;
}

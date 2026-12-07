import { parseSlackChannelConfig } from "./slack.js";

/**
 * Shared plumbing for integration-backed alert channels (SLACK, DISCORD,
 * TELEGRAM, MICROSOFT_TEAMS).
 *
 * All four store the same config shape — `{ integrationId }` pointing at a
 * per-provider integration row — so the credential lives in one table, is
 * rotated in one place, and never lands in `alert_channels.config`.
 */

/**
 * Canonically defined in `slack.ts` (the first implementation of this pattern);
 * re-exported here under a provider-neutral name so the other transports don't
 * read as though they depend on Slack. Deliberately not moved: `slack.ts` is
 * already reviewed and shipped, and a rename there buys nothing today.
 */
export const parseIntegrationChannelConfig = parseSlackChannelConfig;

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
  }): Promise<TRow | null>;
}

/**
 * Resolve a channel's `{ integrationId }` config to its integration row.
 *
 * Always scoped by `organizationId` and `deletedAt: null`. The id arrives from
 * tenant-supplied config, so an unscoped read would let one org deliver through
 * another org's credential — the same guard the Slack transport applies.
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
    select,
  });
  if (!row) {
    throw new Error(`The ${providerLabel} integration for this channel no longer exists.`);
  }
  return row;
}

/**
 * Re-exported so every existing importer (webhook, discord, telegram, msteams)
 * keeps its import path. The implementation moved to `alert-event.ts` to be
 * shared with `slack.ts`, which previously carried a second copy that drifted.
 */
export { toAlertEvent } from "./alert-event.js";

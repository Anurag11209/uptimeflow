
/**
 * Shared plumbing for integration-backed alert channels (SLACK, DISCORD,
 * TELEGRAM, MICROSOFT_TEAMS).
 *
 * All four store the same config shape — `{ integrationId }` pointing at a
 * per-provider integration row — so the credential lives in one table, is
 * rotated in one place, and never lands in `alert_channels.config`.
 */

/**
 * Both now live in `integration-lookup.ts` — one implementation shared with
 * `slack.ts`, which carried a second copy of the resolver. Re-exported here so
 * every existing importer (webhook, discord, telegram, msteams) keeps its
 * import path.
 */
export {
  parseIntegrationChannelConfig,
  resolveIntegration,
  type IntegrationFinder,
} from "./integration-lookup.js";

/**
 * Re-exported so every existing importer (webhook, discord, telegram, msteams)
 * keeps its import path. The implementation moved to `alert-event.ts` to be
 * shared with `slack.ts`, which previously carried a second copy that drifted.
 */
export { toAlertEvent } from "./alert-event.js";

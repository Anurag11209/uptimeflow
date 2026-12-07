import type { AlertChannelType, IntegrationType } from "@backend-uptime/db";

/**
 * The identity a duplicate delivery is judged on.
 *
 * An org-owned integration can be reached by two independent routes: an alert
 * channel bound to a monitor, and an org-wide event subscription. When both
 * matched, both delivered — one outage arrived at the endpoint twice, and a
 * receiver that pages on `incident.opened` paged twice for one incident.
 *
 * Keyed on the integration's TYPE and ID, never its URL. Two integrations that
 * happen to point at the same URL are separate rows the operator created
 * separately, with separate secrets, names and verification state; collapsing
 * them because their endpoints match today would silently stop deliveries the
 * moment someone pointed a second integration at a shared gateway. Equally, the
 * same integration reached by two routes is ONE destination however many routes
 * found it.
 */
export type IntegrationKey = string;

export function integrationKey(type: IntegrationType, integrationId: string): IntegrationKey {
  return `${type}:${integrationId}`;
}

/**
 * Alert-channel type → the integration table it references. EMAIL is absent on
 * purpose: an email channel stores its own address and is its own destination,
 * so two email channels are two real recipients and must never collapse.
 */
const CHANNEL_INTEGRATION_TYPE: Partial<Record<AlertChannelType, IntegrationType>> = {
  SLACK: "SLACK",
  DISCORD: "DISCORD",
  WEBHOOK: "WEBHOOK",
  TELEGRAM: "TELEGRAM",
  MICROSOFT_TEAMS: "MICROSOFT_TEAMS",
};

/** A channel's integration, as its type and id rather than a packed key. */
export interface IntegrationRef {
  type: IntegrationType;
  id: string;
}

/**
 * The integration a channel delivers through, structured.
 *
 * Separate from `channelIntegrationKey` because a caller that has to GROUP by
 * integration type — batching one lookup per type across a page of monitors —
 * needs the type back, and parsing it out of a packed string is how the mapping
 * below ends up duplicated somewhere that can drift from it.
 */
export function channelIntegrationRef(type: AlertChannelType, config: unknown): IntegrationRef | null {
  const integrationType = CHANNEL_INTEGRATION_TYPE[type];
  if (!integrationType) return null;
  const id = (config as { integrationId?: unknown } | null | undefined)?.integrationId;
  if (typeof id !== "string" || id.trim().length === 0) return null;
  return { type: integrationType, id: id.trim() };
}

/**
 * The integration a channel delivers through, or null if it is its own
 * destination and therefore cannot collide with a subscription.
 *
 * Null covers two cases, both deliberate:
 *  - EMAIL, which has no integration at all.
 *  - A legacy `{ url }` WEBHOOK channel, which stores its endpoint inline and
 *    is not backed by an integration row. The org fan-out can only reach
 *    integrations, so such a channel is never the duplicate of a subscription
 *    even when its URL matches one.
 *
 * Shape-checking only — no validation errors are raised here. A malformed
 * config is the transport's problem to report against the delivery it owns;
 * failing here would take down dispatch for every OTHER channel on the monitor.
 */
export function channelIntegrationKey(
  type: AlertChannelType,
  config: unknown,
): IntegrationKey | null {
  const ref = channelIntegrationRef(type, config);
  return ref ? integrationKey(ref.type, ref.id) : null;
}

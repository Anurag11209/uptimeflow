import type { IntegrationEvent } from "@backend-uptime/notifications";
import type { AlertPayload } from "./transports.js";

/**
 * Maps an alert into the provider-agnostic event every message builder renders.
 *
 * ONE implementation on purpose. This mapping previously existed twice — here
 * and in `slack.ts` — and when the recovery-wording bug was fixed for email it
 * was fixed in neither copy, so Slack, Discord, Telegram, Teams and webhook
 * channels all kept announcing recoveries as fresh outages. Duplicated mapping
 * is what let one bug survive in five places.
 *
 * Lives in its own module rather than in `integration-channel.ts` so `slack.ts`
 * can use it without an import cycle (`integration-channel.ts` already imports
 * `parseSlackChannelConfig` from `slack.ts`).
 */

/**
 * `payload.title` and `payload.summary` are read off the incident row, which is
 * written when the incident OPENS and is never rewritten on resolve
 * (`pipeline.ts` openIncident). Passing them straight through made a recovery
 * indistinguishable from an outage: the builders render `title` as the headline
 * and `summary` as the body, so a resolved incident arrived as
 * "<name> is down" with the original `connect ECONNREFUSED` underneath.
 *
 * Both are therefore derived from `kind` on the resolve path. The wording
 * matches the org-integration fan-out (`integrations/dispatcher.ts`), which has
 * always been correct, so one incident now reads the same however it was
 * routed.
 */
export function toAlertEvent(payload: AlertPayload, webUrl: string): IntegrationEvent {
  if (payload.kind === "test") {
    return {
      // A distinct name, so a receiver routing on the event cannot mistake a
      // button press for an outage. Previously this arrived as
      // `incident.opened` with status DOWN.
      event: "alert.test",
      // Both set by the processor and already test-specific: "Test alert from
      // <channel>" and "…No incident was created."
      title: payload.title,
      summary: payload.summary ?? undefined,
      status: "TEST",
      severity: payload.severity ?? undefined,
      // `monitorName` is deliberately omitted: a channel test is not about a
      // monitor, and naming one would invite a receiver to attribute it to a
      // service that is perfectly healthy. The title names the channel.
      //
      // No incident exists either, so the link goes where the operator can act
      // on the result instead of to an incident page that would 404.
      url: `${webUrl}/dashboard/settings/alert-channels`,
      timestamp: payload.occurredAt,
    };
  }

  const opened = payload.kind === "opened";

  return {
    event: opened ? "incident.opened" : "incident.resolved",
    title: opened ? payload.title : `${payload.monitorName} has recovered`,
    summary: opened
      ? (payload.summary ?? undefined)
      : `${payload.monitorName} is responding normally again.`,
    monitorName: payload.monitorName,
    status: opened ? "DOWN" : "RESOLVED",
    // Unchanged across both transitions, deliberately. `severity` describes the
    // INCIDENT and `status` is the field that carries its state, so a resolved
    // major incident correctly renders "Status: RESOLVED / Severity: MAJOR".
    // Rewriting severity to "RESOLVED" — as the email path must, its template
    // having no status field — would break the contract the builders read.
    severity: payload.severity ?? undefined,
    // Incident identity is preserved on both transitions: the link is how a
    // responder gets from the message to the incident, and how a receiver
    // correlates the recovery with the outage it already recorded.
    // Must match the Next.js route (apps/web/app/dashboard/incidents/[id]).
    url: `${webUrl}/dashboard/incidents/${payload.incidentId}`,
    timestamp: payload.occurredAt,
  };
}

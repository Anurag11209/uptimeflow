import { DEMO_ALERT, DEMO_INCIDENT, DEMO_STATUS_UPDATE } from "@/lib/demo-tour";

const STEPS = [
  {
    at: DEMO_INCIDENT.detectedAt,
    title: "The check times out",
    detail: "The incident opens and the monitor alerts its channels.",
  },
  {
    at: DEMO_INCIDENT.acknowledgedAt,
    title: "The team acknowledges",
    detail: "The incident shows who acknowledged it while they investigate.",
  },
  {
    at: DEMO_INCIDENT.recoveredAt,
    title: "Checks pass again",
    detail: "The incident resolves automatically and the team posts the all-clear.",
  },
] as const;

/**
 * Alerts, incidents and customer updates: the demo's sample outage once more,
 * answering who gets notified and what customers see.
 *
 * What the copy says is what the repository does: alert channels can be email,
 * Slack, Discord or a webhook (OFFERED_CHANNEL_TYPES in lib/alert-channels.ts;
 * the worker has no SMS, voice, PagerDuty or Opsgenie transport), and each
 * gets a recovery message too. Acknowledging records who did it (the incident
 * page shows them). A status-page component linked to a monitor follows its
 * health, and incident updates are written by the team.
 *
 * Deliberately not promised: escalation-policy emails to on-call responders
 * and email copies of status updates for subscribers. Their email jobs are
 * queued under ids BullMQ refuses (apps/worker/src/responder-notifier.ts,
 * apps/api/src/services/status-notifier.ts), so neither is sent today.
 * Styles: app/home.css.
 */
export function IncidentFlow() {
  return (
    <section id="alerts" className="uf-section" aria-labelledby="alerts-heading">
      <div className="uf-wrap">
        <div className="uf-section-intro">
          <div>
            <p className="uf-category">Alerts and status pages</p>
            <h2 id="alerts-heading">Who gets alerted, and what customers see</h2>
          </div>
          <div>
            <p className="uf-section-lede">
              The demo&apos;s sample outage of the {DEMO_INCIDENT.monitor}, from the first alert
              to the all-clear.
            </p>
          </div>
        </div>

        <ol className="uf-steps">
          {STEPS.map((step) => (
            <li key={step.at}>
              <time dateTime={step.at}>{step.at} UTC</time>
              <strong>{step.title}</strong>
              <p>{step.detail}</p>
            </li>
          ))}
        </ol>

        <div className="uf-answers">
          <div className="uf-answer">
            <h3>Who gets notified</h3>
            <p>
              Each monitor alerts the channels you attach to it: email, Slack, Discord or a webhook,
              with a second message when it recovers.
            </p>
            <div className="uf-example">
              <div className="uf-example-top">
                <span className="uf-badge">Sample alert</span>
                <span>
                  {DEMO_ALERT.channel} · {DEMO_ALERT.at} UTC
                </span>
              </div>
              <p className="uf-example-kind">
                <span className="uf-dot uf-dot-down" aria-hidden="true" />
                {DEMO_ALERT.label}
              </p>
              <p className="uf-example-title">{DEMO_ALERT.title}</p>
              <p className="uf-example-body">{DEMO_ALERT.detail}</p>
              <p className="uf-example-foot">To {DEMO_ALERT.recipient}</p>
            </div>
          </div>

          <div className="uf-answer">
            <h3>What customers see</h3>
            <p>
              Link a monitor to your public status page and its component shows the outage
              automatically. Your team writes the updates customers read there.
            </p>
            <div className="uf-example">
              <div className="uf-example-top">
                <span className="uf-badge">Sample status page</span>
                <span>{DEMO_STATUS_UPDATE.at} UTC</span>
              </div>
              <p className="uf-example-title">{DEMO_STATUS_UPDATE.title}</p>
              <p className="uf-example-body">{DEMO_STATUS_UPDATE.body}</p>
              <p className="uf-example-component">
                <span>{DEMO_INCIDENT.monitor}</span>
                <span className="uf-example-ok">
                  <span className="uf-dot" aria-hidden="true" />
                  Operational
                </span>
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

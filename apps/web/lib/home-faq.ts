/**
 * The homepage FAQ: questions a visitor weighs before signing up, answered
 * from current product behaviour. tests/home-faq.test.ts holds the answers to
 * the code they describe:
 *  - monitor types are SUPPORTED_MONITOR_TYPES (lib/monitors.ts; gRPC is in the
 *    schema but has no probe, so it is not offered or mentioned), and the
 *    shortest interval is INTERVAL_OPTIONS (lib/monitor-form.ts);
 *  - alert channels are OFFERED_CHANNEL_TYPES (lib/alert-channels.ts), never
 *    the UNDELIVERABLE_TYPES the worker has no transport for; the escalation
 *    engine emails on-call responders until someone acknowledges;
 *  - a public status page (app/status/[slug]) shows components, 90 days of
 *    uptime, active incidents, maintenance, past incidents and an email
 *    subscription;
 *  - sign-up asks for a name, email and password, and a new organization
 *    starts on the Free plan.
 */
export const HOME_FAQ = [
  {
    id: "monitor",
    question: "What can I monitor?",
    answer:
      "Websites and APIs over HTTP or HTTPS, optionally checking the response for a keyword. You can also check TCP ports, ping and DNS records, catch SSL certificates and domain registrations before they expire, and get alerted when a scheduled job stops sending its heartbeat. Checks run as often as every 30 seconds.",
  },
  {
    id: "alerts",
    question: "Where do alerts go?",
    answer:
      "To the channels you attach to each monitor: email, Slack, Discord or your own webhook. Add an escalation policy and Uptime Flow also emails whoever is on call, moving to the next step if nobody acknowledges. The same channels hear when the monitor recovers.",
  },
  {
    id: "status-page",
    question: "What can customers see on a status page?",
    answer:
      "The current status of each component, 90 days of uptime, active incidents, scheduled maintenance and past incidents. Components linked to a monitor update on their own. Incident updates come from your team, and visitors can subscribe to get them by email.",
  },
  {
    id: "card",
    question: "Do I need a credit card to start?",
    answer:
      "No. Sign-up asks for your name, email address and a password, and every new organization starts on the Free plan. Upgrade from Billing whenever you need more.",
  },
] as const;

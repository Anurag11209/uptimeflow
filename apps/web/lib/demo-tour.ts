/**
 * Sample data for the homepage's product tour (components/home/product-tour.tsx).
 *
 * One fictional incident, told three ways: the Monitoring view shows the day
 * it happened, the Incident timeline shows the team handling it, and the
 * Public status page shows what customers were told once it was over. Every
 * view derives its numbers from the same few facts below, so the story can't
 * drift (tests/demo-tour.test.ts checks it). All times are UTC on the sample
 * day. None of this is live data — the tour labels it "Sample workspace".
 */

export const DEMO_MONITORS = ["Website", "Public API", "Checkout"] as const;

export const DEMO_INCIDENT = {
  monitor: "Public API",
  title: "API requests timing out",
  detectedAt: "10:12",
  acknowledgedAt: "10:15",
  recoveredAt: "10:20",
} as const;

/** Minutes since midnight for an "HH:MM" time. */
export function minuteOfDay(time: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) throw new Error(`Not an HH:MM time: ${time}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** How long the Public API was down: detection to recovery. */
export const DEMO_OUTAGE_MINUTES =
  minuteOfDay(DEMO_INCIDENT.recoveredAt) - minuteOfDay(DEMO_INCIDENT.detectedAt);

/** "an 8-minute", "a 5-minute": the article English wants before a number. */
export function articleFor(n: number): "a" | "an" {
  const digits = String(n);
  // Said aloud, only "eight…", "eleven" and "eighteen" start with a vowel sound.
  return digits.startsWith("8") || digits === "11" || digits === "18" ? "an" : "a";
}

const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

/** Small counts read as words ("three monitors"); larger ones stay numerals. */
export function countWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n);
}

export const DEMO_TIMELINE = [
  {
    at: DEMO_INCIDENT.detectedAt,
    title: "Outage detected",
    detail: "API checks timed out. On-call engineer alerted.",
  },
  {
    at: DEMO_INCIDENT.acknowledgedAt,
    title: "Investigation started",
    detail: "The team acknowledged the incident.",
  },
  {
    at: DEMO_INCIDENT.recoveredAt,
    title: "Service recovered",
    detail: `API checks passed again after ${DEMO_OUTAGE_MINUTES} minutes.`,
  },
] as const;

/** What the public status page said once the incident was over. */
export const DEMO_STATUS_UPDATE = {
  at: DEMO_INCIDENT.recoveredAt,
  title: `Resolved · ${DEMO_INCIDENT.monitor}`,
  body: `API requests are succeeding again after ${articleFor(DEMO_OUTAGE_MINUTES)} ${DEMO_OUTAGE_MINUTES}-minute interruption.`,
} as const;

/** Availability across all monitors over the day, as shown: one monitor down for the outage. */
export function availabilityPct(): string {
  const monitorMinutes = 24 * 60 * DEMO_MONITORS.length;
  return ((1 - DEMO_OUTAGE_MINUTES / monitorMinutes) * 100).toFixed(2);
}

/** Hourly median response time of the Public API, 00:00–23:00. */
export const DEMO_HOURLY_MEDIAN_MS: readonly number[] = [
  91, 120, 105, 96, 114, 106, 135, 130, 158, 206, 360, 244, 145, 123, 139, 133, 117, 127, 108, 117,
  110, 106, 102, 98,
];

/** Top of the chart's y-axis. */
export const DEMO_CHART_MAX_MS = 400;

export const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/** The slowest hour and where the chart says it settled, for the chart's text alternative. */
export function latencyStory() {
  const peak = Math.max(...DEMO_HOURLY_MEDIAN_MS);
  const peakHour = DEMO_HOURLY_MEDIAN_MS.indexOf(peak);
  const settledHour = Math.min(peakHour + 2, DEMO_HOURLY_MEDIAN_MS.length - 1);
  const settled = DEMO_HOURLY_MEDIAN_MS[settledHour] ?? peak;
  return {
    peak,
    peakHour,
    settledHour,
    settled,
    summary: `Hourly median response times peaked at ${peak} milliseconds at ${hourLabel(peakHour)} UTC, then fell to ${settled} milliseconds by ${hourLabel(settledHour)}.`,
  };
}

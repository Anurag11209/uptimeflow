/**
 * Sample data for the homepage's dashboard demo.
 *
 * Everything here is invented for a fictional company, "Acme Cloud", and the
 * page renders it under a visible "Sample data" label: it never comes from, or
 * passes itself off as, a real organization's monitors. Targets use the
 * reserved `.example` TLD (RFC 2606), so nothing points at a real host.
 *
 * Pure and deterministic — no clock, no randomness, no API call — so the
 * homepage renders identical markup on every request and needs no session.
 * The headline figures are derived from the rows rather than typed in, and the
 * derivations are unit-tested (tests/demo-dashboard.test.ts), so the summary
 * can never disagree with the monitors and incidents shown beneath it.
 */
import type { ChartPoint } from "@/lib/chart";

export type DemoCheckStatus = "UP" | "DEGRADED" | "DOWN";
export type DemoMonitorType = "HTTP" | "KEYWORD" | "TCP" | "SSL" | "DNS";
export type DemoIncidentStatus = "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
export type DemoSeverity = "CRITICAL" | "MAJOR" | "MINOR" | "WARNING";

export interface DemoMonitor {
  id: string;
  name: string;
  type: DemoMonitorType;
  target: string;
  intervalSeconds: number;
  /** Probe regions each check runs from. */
  regions: number;
  /** Latest response time in ms. */
  responseMs: number;
  /** 30-day availability, percent. */
  uptime30dPct: number;
  /** Most recent checks, oldest → newest. */
  checks: DemoCheckStatus[];
}

export interface DemoIncident {
  id: string;
  title: string;
  monitorId: string;
  status: DemoIncidentStatus;
  severity: DemoSeverity;
  /** Relative start time, as the dashboard shows it ("3m ago"). */
  startedAgo: string;
  /** Who has it, or how it ended. */
  detail: string;
}

export interface DemoOnCall {
  name: string;
  schedule: string;
  handoff: string;
}

const CHECK_CODES: Record<string, DemoCheckStatus> = { U: "UP", D: "DEGRADED", X: "DOWN" };

/** "UUUD" → UP, UP, UP, DEGRADED. Keeps the sample strips readable below. */
export function parseChecks(code: string): DemoCheckStatus[] {
  return [...code].map((c) => {
    const status = CHECK_CODES[c];
    if (!status) throw new Error(`Unknown check code "${c}" (use U, D or X)`);
    return status;
  });
}

export const DEMO_ORG = { name: "Acme Cloud" } as const;

export const DEMO_MONITORS: DemoMonitor[] = [
  {
    id: "public-api",
    name: "Public API",
    type: "HTTP",
    target: "https://api.acme.example/health",
    intervalSeconds: 30,
    regions: 6,
    responseMs: 84,
    uptime30dPct: 99.99,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "checkout",
    name: "Checkout service",
    type: "HTTP",
    target: "https://shop.acme.example/api/checkout",
    intervalSeconds: 30,
    regions: 6,
    responseMs: 612,
    uptime30dPct: 99.91,
    // Latency crept over the 500 ms threshold four minutes ago, flapped once,
    // then stayed slow — which is what opened the incident below.
    checks: parseChecks("UUUUUUUUUUUUUUUUDUDDDDDD"),
  },
  {
    id: "auth",
    name: "Auth service",
    type: "HTTP",
    target: "https://auth.acme.example/healthz",
    intervalSeconds: 30,
    regions: 6,
    responseMs: 97,
    uptime30dPct: 99.98,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "marketing",
    name: "Marketing site",
    type: "KEYWORD",
    target: "https://acme.example",
    intervalSeconds: 60,
    regions: 4,
    responseMs: 143,
    uptime30dPct: 99.99,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "status-page",
    name: "Status page",
    type: "KEYWORD",
    target: "https://status.acme.example",
    intervalSeconds: 60,
    regions: 4,
    responseMs: 118,
    uptime30dPct: 100,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "postgres",
    name: "Postgres primary",
    type: "TCP",
    target: "db.acme.example:5432",
    intervalSeconds: 60,
    regions: 3,
    responseMs: 12,
    uptime30dPct: 99.97,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "dns",
    name: "DNS · acme.example",
    type: "DNS",
    target: "acme.example A",
    intervalSeconds: 300,
    regions: 3,
    responseMs: 22,
    uptime30dPct: 100,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
  {
    id: "tls",
    name: "TLS certificate",
    type: "SSL",
    target: "acme.example:443",
    intervalSeconds: 3600,
    regions: 2,
    responseMs: 41,
    uptime30dPct: 100,
    checks: parseChecks("UUUUUUUUUUUUUUUUUUUUUUUU"),
  },
];

export const DEMO_INCIDENTS: DemoIncident[] = [
  {
    id: "inc-checkout-latency",
    title: "Checkout p95 latency above 500 ms",
    monitorId: "checkout",
    status: "ACKNOWLEDGED",
    severity: "MINOR",
    startedAgo: "3m ago",
    detail: "Acknowledged by Priya S. (on call)",
  },
  {
    id: "inc-postgres-refused",
    title: "Postgres primary refused connections",
    monitorId: "postgres",
    status: "RESOLVED",
    severity: "MAJOR",
    startedAgo: "9h ago",
    detail: "Resolved in 4m · failover to replica",
  },
  {
    id: "inc-marketing-503",
    title: "Marketing site returned 503 from Frankfurt",
    monitorId: "marketing",
    status: "RESOLVED",
    severity: "WARNING",
    startedAgo: "2d ago",
    detail: "Resolved in 2m · CDN purge",
  },
];

export const DEMO_ON_CALL: DemoOnCall = {
  name: "Priya S.",
  schedule: "Platform · primary",
  handoff: "Hands off in 6h",
};

/** A monitor's health is its latest check. */
export function demoHealth(monitor: Pick<DemoMonitor, "checks">): DemoCheckStatus {
  return monitor.checks[monitor.checks.length - 1] ?? "UP";
}

/** Response time for the checkout monitor over the last 24 h, in 30-minute buckets. */
export const DEMO_LATENCY_MONITOR_ID = "checkout";

// Fixed wobble so the line looks measured, not drawn; repeats every 8 buckets.
const LATENCY_JITTER = [0, 14, -9, 22, -4, 11, -16, 6];
// The last hour: the slowdown that the open incident is about.
const LATENCY_SPIKE = [448, 612];

export function buildDemoLatency(): ChartPoint[] {
  const BUCKETS = 48;
  const HALF_HOUR_MS = 30 * 60_000;
  const steady = BUCKETS - LATENCY_SPIKE.length;
  const values = [
    // Quiet overnight, busier through the day: one sine period across 24 h.
    ...Array.from({ length: steady }, (_, i) =>
      Math.round(
        205 +
          40 * Math.sin((i / BUCKETS) * 2 * Math.PI - Math.PI / 2) +
          LATENCY_JITTER[i % LATENCY_JITTER.length]!,
      ),
    ),
    ...LATENCY_SPIKE,
  ];
  return values.map((value, i) => ({ t: i * HALF_HOUR_MS, value }));
}

export interface DemoSummary {
  monitorCount: number;
  upCount: number;
  /** Monitors whose latest check is degraded or down. */
  needsAttention: number;
  /** Incidents not yet resolved (open or acknowledged). */
  activeIncidents: number;
  acknowledgedIncidents: number;
  /** Mean 30-day availability across monitors, percent. */
  uptime30dPct: number;
  /** Mean of the monitors' latest response times, ms. */
  avgResponseMs: number;
  /** Probe checks per day: each monitor's checks/day × its regions. */
  checksPerDay: number;
}

export function summarizeDemo(
  monitors: DemoMonitor[] = DEMO_MONITORS,
  incidents: DemoIncident[] = DEMO_INCIDENTS,
): DemoSummary {
  const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  const upCount = monitors.filter((m) => demoHealth(m) === "UP").length;
  const active = incidents.filter((i) => i.status !== "RESOLVED");
  return {
    monitorCount: monitors.length,
    upCount,
    needsAttention: monitors.length - upCount,
    activeIncidents: active.length,
    acknowledgedIncidents: active.filter((i) => i.status === "ACKNOWLEDGED").length,
    uptime30dPct: mean(monitors.map((m) => m.uptime30dPct)),
    avgResponseMs: mean(monitors.map((m) => m.responseMs)),
    checksPerDay: monitors.reduce((sum, m) => sum + (86_400 / m.intervalSeconds) * m.regions, 0),
  };
}

/** 68592 → "68.6K". Fixed locale so the server markup never varies. */
export function formatCompact(n: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(
    n,
  );
}

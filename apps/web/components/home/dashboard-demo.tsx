import {
  Activity,
  BarChart3,
  BellRing,
  LayoutPanelTop,
  Radar,
  Settings,
  Siren,
  Timer,
  Wrench,
} from "lucide-react";
import { LogoMark } from "@/components/brand/logo";
import { AreaChart } from "@/components/charts/area-chart";
import { Badge } from "@/components/ui/badge";
import {
  DEMO_INCIDENTS,
  DEMO_LATENCY_MONITOR_ID,
  DEMO_MONITORS,
  DEMO_ON_CALL,
  DEMO_ORG,
  buildDemoLatency,
  demoHealth,
  formatCompact,
  summarizeDemo,
  type DemoCheckStatus,
  type DemoIncidentStatus,
  type DemoMonitor,
  type DemoSeverity,
} from "@/lib/demo-dashboard";
import { cn } from "@/lib/utils";

/**
 * A read-only replica of the dashboard overview, filled with sample data
 * (lib/demo-dashboard.ts), for the homepage.
 *
 * It is a server component on purpose. The real dashboard's widgets live in
 * "use client" modules that fetch with a session; this renders the same visual
 * language as static markup instead — no API call, no JS, and nothing for the
 * nonce CSP to block. The window chrome carries a "Sample data" badge so the
 * numbers are never mistaken for anyone's real fleet.
 */

const LATENCY_THRESHOLD_MS = 500;

// Mirrors the dashboard sidebar (app/dashboard/layout.tsx), minus the links.
const SIDEBAR = [
  { label: "Overview", icon: Activity, active: true },
  { label: "Monitors", icon: Radar },
  { label: "Incidents", icon: Siren, count: summarizeDemo().activeIncidents },
  { label: "Analytics", icon: BarChart3 },
  { label: "Maintenance", icon: Wrench },
  { label: "Status pages", icon: LayoutPanelTop },
  { label: "Settings", icon: Settings },
];

const HEALTH: Record<
  DemoCheckStatus,
  { label: string; tone: "up" | "brand" | "down"; bg: string }
> = {
  UP: { label: "Up", tone: "up", bg: "bg-up" },
  DEGRADED: { label: "Degraded", tone: "brand", bg: "bg-warn" },
  DOWN: { label: "Down", tone: "down", bg: "bg-down" },
};

const INCIDENT_STATUS: Record<
  DemoIncidentStatus,
  { label: string; tone: "down" | "brand" | "up" }
> = {
  OPEN: { label: "Open", tone: "down" },
  ACKNOWLEDGED: { label: "Acked", tone: "brand" },
  RESOLVED: { label: "Resolved", tone: "up" },
};

const SEVERITY_TEXT: Record<DemoSeverity, string> = {
  CRITICAL: "text-down",
  MAJOR: "text-down",
  MINOR: "text-warn",
  WARNING: "text-muted",
};

function ago(seconds: number): string {
  if (seconds < 30) return "just now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

function HealthPill({ status }: { status: DemoCheckStatus }) {
  const h = HEALTH[status];
  return (
    <Badge tone={h.tone} className="justify-self-start">
      <span className={cn("size-1.5 rounded-full", h.bg, status !== "UP" && "status-dot")} />
      {h.label}
    </Badge>
  );
}

/** Same reading as the dashboard's HeartbeatStrip: one tick per check, oldest → newest. */
function Strip({ monitor, className }: { monitor: DemoMonitor; className?: string }) {
  const { checks, intervalSeconds } = monitor;
  const up = checks.filter((c) => c === "UP").length;
  return (
    <div
      role="img"
      aria-label={`${up} of ${checks.length} recent checks up`}
      className={cn("flex h-5 items-center gap-[2px]", className)}
    >
      {checks.map((c, i) => (
        <span
          key={i}
          title={`${HEALTH[c].label} · ${ago((checks.length - 1 - i) * intervalSeconds)}`}
          className={cn("h-full min-w-[2px] flex-1 rounded-[1px]", HEALTH[c].bg)}
        />
      ))}
    </div>
  );
}

function Kpi({
  icon: Icon,
  label,
  value,
  hint,
  tone = "text-text",
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  hint: string;
  tone?: string;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-line-soft bg-panel p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] uppercase tracking-wider text-muted">{label}</span>
        <Icon className={cn("size-3.5 shrink-0", tone === "text-text" ? "text-muted" : tone)} />
      </div>
      <p
        className={cn(
          "mt-1.5 truncate font-[family-name:var(--font-display)] text-xl font-semibold tabular-nums",
          tone,
        )}
      >
        {value}
      </p>
      <p className="mt-0.5 truncate text-[11px] text-muted">{hint}</p>
    </div>
  );
}

function PanelHeader({ title, meta }: { title: string; meta: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line-soft px-4 py-3">
      <h3 className="font-[family-name:var(--font-display)] text-sm font-semibold text-text">
        {title}
      </h3>
      <span className="font-[family-name:var(--font-mono)] text-[11px] text-muted">{meta}</span>
    </div>
  );
}

export function DashboardDemo({ className }: { className?: string }) {
  const s = summarizeDemo();
  const latency = buildDemoLatency();
  const charted = DEMO_MONITORS.find((m) => m.id === DEMO_LATENCY_MONITOR_ID)!;
  const healthy = s.needsAttention === 0;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border border-line bg-ink shadow-2xl shadow-black/50",
        className,
      )}
    >
      {/* Window bar */}
      <div className="flex items-center gap-3 border-b border-line-soft bg-panel px-3.5 py-2.5 sm:px-4">
        <div aria-hidden className="flex shrink-0 gap-1.5">
          <span className="size-2.5 rounded-full bg-line" />
          <span className="size-2.5 rounded-full bg-line" />
          <span className="size-2.5 rounded-full bg-line" />
        </div>
        <p className="min-w-0 flex-1 truncate text-center font-[family-name:var(--font-mono)] text-[11px] text-muted">
          {DEMO_ORG.name} · Overview
        </p>
        <Badge tone="brand" className="shrink-0">
          Sample data
        </Badge>
      </div>

      <div className="flex">
        {/* Sidebar — decorative, so hidden from assistive tech */}
        <aside
          aria-hidden
          className="hidden w-48 shrink-0 flex-col gap-0.5 border-r border-line-soft bg-panel-2 p-3 lg:flex"
        >
          <div className="mb-3 flex items-center gap-2 border-b border-line-soft px-1.5 pb-3">
            <LogoMark className="size-6" />
            <span className="truncate text-sm font-medium text-text">{DEMO_ORG.name}</span>
          </div>
          {SIDEBAR.map((item) => {
            const Icon = item.icon;
            return (
              <span
                key={item.label}
                className={cn(
                  "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px]",
                  item.active
                    ? "border border-line-soft bg-panel font-medium text-text"
                    : "text-muted",
                )}
              >
                <Icon className="size-3.5 shrink-0" />
                <span className="flex-1">{item.label}</span>
                {item.count ? (
                  <span className="rounded-full bg-warn/15 px-1.5 font-[family-name:var(--font-mono)] text-[10px] text-warn">
                    {item.count}
                  </span>
                ) : null}
              </span>
            );
          })}
        </aside>

        <div className="min-w-0 flex-1 space-y-4 p-3.5 sm:space-y-5 sm:p-6">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <p className="font-[family-name:var(--font-display)] text-lg font-semibold tracking-tight text-text sm:text-xl">
                {DEMO_ORG.name}
              </p>
              <p className="text-xs text-muted sm:text-sm">
                Operational snapshot for your organization.
              </p>
            </div>
            <span className="inline-flex items-center gap-2 rounded-full border border-line-soft bg-panel px-2.5 py-1 font-[family-name:var(--font-mono)] text-[11px] text-muted">
              <span className="size-1.5 rounded-full bg-up" />
              Auto-refresh 30s
            </span>
          </div>

          {/* Status hero — the same headline the real overview leads with */}
          <div
            className={cn(
              "flex flex-col gap-4 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5",
              healthy ? "border-up/30 bg-up/5" : "border-warn/30 bg-warn/5",
            )}
          >
            <div className="flex items-center gap-3.5">
              <span
                className={cn(
                  "grid size-10 shrink-0 place-items-center rounded-full border",
                  healthy ? "border-up/40 bg-up/10" : "border-warn/40 bg-warn/10",
                )}
              >
                <span
                  className={cn("status-dot size-2.5 rounded-full", healthy ? "bg-up" : "bg-warn")}
                />
              </span>
              <div className="min-w-0">
                <p className="font-[family-name:var(--font-display)] text-base font-semibold text-text sm:text-lg">
                  {healthy
                    ? "All monitors operational"
                    : `${plural(s.needsAttention, "monitor")} ${s.needsAttention === 1 ? "needs" : "need"} attention`}
                </p>
                <p className="text-xs text-muted sm:text-sm">
                  {plural(s.monitorCount, "monitor")} · {plural(s.activeIncidents, "open incident")}
                </p>
              </div>
            </div>
            <div className="sm:text-right">
              <p className="font-[family-name:var(--font-display)] text-2xl font-semibold tabular-nums text-text sm:text-3xl">
                {s.uptime30dPct.toFixed(2)}%
              </p>
              <p className="text-xs text-muted">uptime · last 30 days</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
            <Kpi
              icon={Timer}
              label="Avg response"
              value={`${Math.round(s.avgResponseMs)} ms`}
              hint="all monitors"
            />
            <Kpi
              icon={Radar}
              label="Checks / 24h"
              value={formatCompact(s.checksPerDay)}
              hint="from up to 6 regions"
            />
            <Kpi
              icon={Siren}
              label="Open incidents"
              value={String(s.activeIncidents)}
              hint={`${s.acknowledgedIncidents} acknowledged`}
              tone={s.activeIncidents > 0 ? "text-warn" : "text-text"}
            />
            <Kpi
              icon={BellRing}
              label="On call"
              value={DEMO_ON_CALL.name}
              hint={DEMO_ON_CALL.schedule}
            />
          </div>

          <div className="grid gap-4 sm:gap-5 xl:grid-cols-[1.45fr_1fr]">
            <div className="min-w-0 rounded-lg border border-line-soft bg-panel">
              <PanelHeader title="Monitors" meta={`${s.upCount}/${s.monitorCount} up`} />
              <ul className="divide-y divide-line-soft">
                {DEMO_MONITORS.map((m) => {
                  const slow = m.responseMs > LATENCY_THRESHOLD_MS;
                  return (
                    // Mobile: name + latency on top, pill + strip beneath.
                    // From sm: one line — pill, name, strip, latency.
                    <li
                      key={m.id}
                      className="grid grid-cols-[6.25rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3 sm:grid-cols-[6.25rem_minmax(0,1fr)_8rem_3.75rem]"
                    >
                      <div className="col-start-1 row-start-2 sm:row-start-1">
                        <HealthPill status={demoHealth(m)} />
                      </div>
                      <div className="col-span-2 col-start-1 row-start-1 min-w-0 sm:col-span-1 sm:col-start-2">
                        <p className="truncate text-sm font-medium text-text">{m.name}</p>
                        <p className="truncate font-[family-name:var(--font-mono)] text-[11px] text-muted">
                          {m.type} · {m.target}
                        </p>
                      </div>
                      <Strip
                        monitor={m}
                        className="col-span-2 col-start-2 row-start-2 sm:col-span-1 sm:col-start-3 sm:row-start-1"
                      />
                      <span
                        className={cn(
                          "col-start-3 row-start-1 text-right font-[family-name:var(--font-mono)] text-xs tabular-nums sm:col-start-4",
                          slow ? "text-warn" : "text-muted",
                        )}
                      >
                        {m.responseMs} ms
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="flex min-w-0 flex-col gap-4 sm:gap-5">
              <div className="rounded-lg border border-line-soft bg-panel p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-[family-name:var(--font-display)] text-sm font-semibold text-text">
                      Response time
                    </h3>
                    <p className="text-xs text-muted">
                      {charted.name} · last 24 h · alert at {LATENCY_THRESHOLD_MS}&nbsp;ms
                    </p>
                  </div>
                  <span className="shrink-0 font-[family-name:var(--font-mono)] text-xs text-warn">
                    {charted.responseMs} ms
                  </span>
                </div>
                <AreaChart
                  points={latency}
                  label={`${charted.name} response time, last 24 hours`}
                  unit="ms"
                  tone="brand"
                  max={700}
                  className="mt-3"
                />
              </div>

              <div className="min-w-0 rounded-lg border border-line-soft bg-panel">
                <PanelHeader title="Incidents" meta={`${s.activeIncidents} open`} />
                <ul className="divide-y divide-line-soft">
                  {DEMO_INCIDENTS.map((i) => {
                    const st = INCIDENT_STATUS[i.status];
                    return (
                      <li key={i.id} className="px-4 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-sm font-medium leading-snug text-balance text-text">
                            {i.title}
                          </p>
                          <Badge tone={st.tone} className="shrink-0">
                            {st.label}
                          </Badge>
                        </div>
                        <p className="mt-1 font-[family-name:var(--font-mono)] text-[11px] text-muted">
                          <span className={SEVERITY_TEXT[i.severity]}>
                            {i.severity.toLowerCase()}
                          </span>{" "}
                          · {i.startedAgo} · {i.detail}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

"use client";

import Link from "next/link";
import { Activity, AlertTriangle, Mail, Radio, ScrollText, Users } from "lucide-react";
import { Card } from "@/components/ui/card";
import { HealthBadge } from "@/components/monitors/health-badge";
import { HeartbeatStrip } from "@/components/monitors/heartbeat-strip";
import { LiveRefreshIndicator } from "@/components/dashboard/live-refresh-indicator";
import { OnboardingChecklist } from "@/components/dashboard/onboarding-checklist";
import { hasPermission } from "@backend-uptime/shared";
import { useActiveOrg, useAuditLogs, useOverview } from "@/lib/queries";
import { monitorTarget, useMonitors, type MonitorListItem } from "@/lib/monitors";

const ACTION_LABELS: Record<string, string> = {
  "user.signed_up": "signed up",
  "user.signed_in": "signed in",
  "user.password_reset": "reset password",
  "member.invited": "invited a member",
  "organization.created": "created the organization",
};

function MiniStat({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string | number;
}) {
  return (
    <div className="uf-work-stat">
      <Icon className="size-4 shrink-0 text-brand" />
      <div className="min-w-0">
        <p className="font-[family-name:var(--font-display)] text-sm font-semibold leading-none tabular-nums">
          {value}
        </p>
        <p className="mt-1 truncate text-[11px] uppercase tracking-wider text-muted">{label}</p>
      </div>
    </div>
  );
}

/** Aggregate uptime across all monitors' recent-check strips (client-side, cheap). */
function aggregateUptimePct(monitors: { recentChecks: { status: string }[] }[]): number | null {
  const all = monitors.flatMap((m) => m.recentChecks);
  if (all.length === 0) return null;
  const up = all.filter((c) => c.status === "UP").length;
  return (up / all.length) * 100;
}

function monitorSummary(
  monitors: MonitorListItem[],
  total: number | undefined,
  state: { pending: boolean; unavailable: boolean; more: boolean },
) {
  if (state.unavailable) return { title: "Monitor health unavailable", tone: "neutral" };
  if (state.pending) return { title: "Checking monitors…", tone: "neutral" };
  if (total === 0 && monitors.length === 0) return { title: "No monitors yet", tone: "neutral" };

  const affected = monitors.filter((m) =>
    ["DOWN", "DEGRADED", "RECOVERING"].includes(m.health),
  ).length;
  if (affected > 0) {
    const title =
      affected === 1 ? "1 monitor needs attention" : `${affected} monitors need attention`;
    return { title, tone: "attention" };
  }
  if (
    !state.more &&
    monitors.length > 0 &&
    monitors.length === total &&
    monitors.every((m) => m.health === "UP")
  ) {
    return { title: "All monitors operational", tone: "healthy" };
  }
  return { title: "Monitor status overview", tone: "neutral" };
}

export default function DashboardOverviewPage() {
  const { data: activeOrg, isPending: orgPending } = useActiveOrg();
  const orgId = activeOrg?.organization.id;
  const role = activeOrg?.role;

  const { data: overview, isPending: overviewPending } = useOverview(orgId);
  const canReadMonitors = role ? hasPermission(role, "monitor", ["read"]) : false;
  const canManage = role ? hasPermission(role, "monitor", ["create", "update", "delete"]) : false;
  const {
    data: monitorPage,
    isPending: monitorsPending,
    isError: monitorsFailed,
  } = useMonitors(orgId, canReadMonitors);

  const canReadAudit = role ? hasPermission(role, "auditLog", ["read"]) : false;
  const { data: auditLogs } = useAuditLogs(orgId, 6, canReadAudit);

  if (orgPending || overviewPending) {
    return (
      <div className="space-y-6">
        <div className="h-8 w-48 animate-pulse rounded bg-panel" />
        <div className="h-32 animate-pulse rounded-lg bg-panel" />
        <div className="h-64 animate-pulse rounded-lg bg-panel" />
      </div>
    );
  }

  const stats = overview?.stats;
  const monitors = monitorPage?.items ?? [];
  const uptimePct = aggregateUptimePct(monitors);
  const health = monitorSummary(monitors, stats?.monitors, {
    pending: monitorsPending,
    unavailable: !canReadMonitors || monitorsFailed,
    more: Boolean(monitorPage?.nextCursor),
  });

  return (
    <div className="uf-overview">
      <div className="uf-overview-heading">
        <div>
          <p className="uf-work-kicker">Workspace overview</p>
          <h1>{overview?.organization?.name ?? activeOrg?.organization.name ?? "Overview"}</h1>
        </div>
        <LiveRefreshIndicator intervalSeconds={30} orgId={orgId} />
      </div>

      <section className="uf-health" data-tone={health.tone} aria-label="Monitor health">
        <span className="uf-health-symbol" aria-hidden="true">
          <Activity size={23} />
        </span>
        <div className="min-w-0">
          <h2>{health.title}</h2>
          <p>
            {stats
              ? `${stats.monitors} monitor${stats.monitors === 1 ? "" : "s"} · ${stats.openIncidents} open incident${stats.openIncidents === 1 ? "" : "s"}`
              : "Workspace totals unavailable"}
          </p>
        </div>
        {uptimePct !== null && (
          <div className="uf-health-uptime">
            <strong>{uptimePct.toFixed(2)}%</strong>
            <p>uptime across recent checks</p>
          </div>
        )}
      </section>

      <OnboardingChecklist orgId={orgId} canManage={canManage} />

      <section className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <Card>
          <div className="flex items-center justify-between border-b border-line-soft p-5">
            <h2 className="font-[family-name:var(--font-display)] font-semibold">Monitors</h2>
            <Link href="/dashboard/monitors" className="text-xs text-muted hover:text-brand">
              View all →
            </Link>
          </div>
          {!canReadMonitors || monitorsFailed ? (
            <p className="px-5 py-10 text-center text-sm text-muted">
              Monitor details unavailable.
            </p>
          ) : monitorsPending ? (
            <div className="space-y-3 p-5">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-10 animate-pulse rounded bg-panel-2" />
              ))}
            </div>
          ) : monitors.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 px-5 py-12 text-center">
              <Radio className="size-6 text-brand" aria-hidden="true" />
              <p className="max-w-xs text-sm leading-relaxed text-muted">
                No monitors yet. Create one to start tracking uptime, latency, and incidents across
                your endpoints.
              </p>
              {canManage && (
                <Link
                  href="/dashboard/monitors/new"
                  className="text-sm font-medium text-brand hover:underline"
                >
                  New monitor
                </Link>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-line-soft">
              {monitors.slice(0, 6).map((m) => (
                <li key={m.id}>
                  <Link
                    href={`/dashboard/monitors/${m.id}`}
                    className="flex items-center gap-4 px-5 py-3 hover:bg-panel-2/50"
                  >
                    <HealthBadge health={m.health} />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-text">
                      {m.name}
                      <span className="ml-2 truncate font-[family-name:var(--font-mono)] text-xs font-normal text-muted">
                        {monitorTarget(m)}
                      </span>
                    </span>
                    <HeartbeatStrip
                      checks={m.recentChecks}
                      size={16}
                      className="hidden w-24 sm:flex"
                    />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <div className="flex items-center justify-between border-b border-line-soft p-5">
            <h2 className="font-[family-name:var(--font-display)] font-semibold">
              Recent activity
            </h2>
          </div>
          {!canReadAudit ? (
            <p className="px-5 py-10 text-center text-xs text-muted">
              Your role doesn&apos;t have access to the audit log.
            </p>
          ) : auditLogs && auditLogs.items.length > 0 ? (
            <ul className="divide-y divide-line-soft">
              {auditLogs.items.map((log) => (
                <li
                  key={log.id}
                  className="flex items-center justify-between gap-3 px-5 py-3 font-[family-name:var(--font-mono)] text-xs"
                >
                  <span className="truncate text-muted">
                    {ACTION_LABELS[log.action] ?? log.action}
                  </span>
                  <time className="shrink-0 text-muted/60">
                    {new Date(log.createdAt).toLocaleString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-5 py-10 text-center text-xs text-muted">No recorded activity yet.</p>
          )}
        </Card>
      </section>

      {/* Org-admin stats: useful, but secondary to operational health. */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MiniStat icon={Users} label="Members" value={stats?.members ?? "—"} />
        <MiniStat icon={Mail} label="Pending invites" value={stats?.pendingInvitations ?? "—"} />
        <MiniStat
          icon={ScrollText}
          label="Audit events (30d)"
          value={stats?.auditEventsLast30d ?? "—"}
        />
        <MiniStat icon={AlertTriangle} label="Open incidents" value={stats?.openIncidents ?? "—"} />
      </section>
    </div>
  );
}

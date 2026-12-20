"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, BellRing, CheckCircle2, LayoutPanelTop, Radar, Users, X } from "lucide-react";
import { useAlertChannels, useMonitors } from "@/lib/monitors";
import { useMembers } from "@/lib/queries";
import { useStatusPages } from "@/lib/status-pages";

interface OnboardingChecklistProps {
  orgId: string | undefined;
  canManage: boolean;
}

const ONBOARDING_DISMISS_KEY = "uptimeflow:onboarding-dismissed";

export function OnboardingChecklist({ orgId, canManage }: OnboardingChecklistProps) {
  const [dismissed, setDismissed] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  const monitorsQuery = useMonitors(orgId, Boolean(orgId));
  const channelsQuery = useAlertChannels(orgId, Boolean(orgId));
  const statusPagesQuery = useStatusPages(orgId, Boolean(orgId));
  const membersQuery = useMembers(orgId, Boolean(orgId));

  useEffect(() => {
    const stored = window.localStorage.getItem(ONBOARDING_DISMISS_KEY);
    if (stored === "1") setDismissed(true);
    setHydrated(true);
  }, []);

  function onDismiss() {
    setDismissed(true);
    window.localStorage.setItem(ONBOARDING_DISMISS_KEY, "1");
  }

  if (!hydrated || dismissed) return null;

  const hasMonitors = (monitorsQuery.data?.items.length ?? 0) > 0;
  const hasChannels = (channelsQuery.data?.items.length ?? 0) > 0;
  const hasStatusPages = (statusPagesQuery.data?.items.length ?? 0) > 0;
  const hasMembers = (membersQuery.data?.items.length ?? 0) > 1;

  const steps = [
    {
      id: "monitor",
      label: "Create your first monitor",
      description: "Track uptime and response time for a website or API.",
      icon: Radar,
      href: "/dashboard/monitors/new",
      actionText: "New monitor",
      completed: hasMonitors,
    },
    {
      id: "alerts",
      label: "Connect an alert channel",
      description: "Choose where your team receives outage and recovery alerts.",
      icon: BellRing,
      href: "/dashboard/settings/alert-channels",
      actionText: "Add channel",
      completed: hasChannels,
    },
    {
      id: "status-page",
      label: "Launch a public status page",
      description: "Share service health and incident updates with customers.",
      icon: LayoutPanelTop,
      href: "/dashboard/status-pages",
      actionText: "Status pages",
      completed: hasStatusPages,
    },
    {
      id: "team",
      label: "Invite team members",
      description: "Give teammates access to this workspace.",
      icon: Users,
      href: "/dashboard/settings/members",
      actionText: "Invite team",
      completed: hasMembers,
    },
  ];

  const completedCount = steps.filter((s) => s.completed).length;
  const allDone = completedCount === steps.length;

  // Don't clutter the UI if user has already accomplished all 4 steps
  if (allDone) return null;

  return (
    <section className="uf-setup" aria-labelledby="workspace-setup-heading">
      <button
        className="uf-setup-dismiss"
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss setup guide"
      >
        <X size={16} />
      </button>
      <div className="uf-setup-intro">
        <h2 id="workspace-setup-heading">Workspace setup</h2>
        <p>Connect your first service and choose how your team hears about incidents.</p>
        <div className="uf-setup-art" aria-hidden="true">
          <span className="uf-setup-orbit">
            <span className="uf-mark" />
          </span>
        </div>
        <div className="uf-setup-progress">
          <span>
            {completedCount} of {steps.length} complete
          </span>
          <div aria-hidden="true" className="uf-progress-track">
            {steps.map((step, index) => (
              <i key={step.id} data-filled={index < completedCount} />
            ))}
          </div>
        </div>
      </div>
      <ul className="uf-setup-steps">
        {steps.map(({ id, label, icon: Icon, completed, href, description, actionText }) => (
          <li key={id} data-completed={completed}>
            <span className="uf-step-icon" aria-hidden="true">
              {completed ? <CheckCircle2 size={19} /> : <Icon size={19} />}
            </span>
            <div className="uf-step-copy">
              <h3>
                {label}
                {completed && <span className="sr-only">, complete</span>}
              </h3>
              <p>{description}</p>
            </div>
            {!completed && canManage && (
              <Link href={href} className="uf-step-action" aria-label={actionText}>
                <span>{actionText}</span>
                <ArrowRight size={15} aria-hidden="true" />
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

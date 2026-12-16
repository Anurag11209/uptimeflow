import { AppError } from "@backend-uptime/shared";
import type { PrismaClient, PlanTier, SubscriptionStatus } from "@backend-uptime/db";

/** Countable resources whose creation is capped by the plan. */
export type LimitedResource = "monitor" | "seat" | "statusPage";

/** Boolean plan capabilities (forward-looking metered channels gate on these). */
export type Capability = "sms" | "voice" | "sso" | "advancedAnalytics" | "customDomains";

export interface EffectiveLimits {
  tier: PlanTier;
  planName: string;
  monitorLimit: number | null; // null = unlimited
  seatLimit: number | null;
  statusPageLimit: number | null;
  smsEnabled: boolean;
  voiceEnabled: boolean;
  ssoEnabled: boolean;
  advancedAnalytics: boolean;
  customDomainsEnabled: boolean;
  /** Included metered units per metric, e.g. { sms: 500, voice_minutes: 0 }. */
  meteredAllowances: Record<string, number>;
}

export interface ResourceUsage {
  limit: number | null;
  used: number;
  /** null when the limit is unlimited. */
  remaining: number | null;
}

export interface PlanSummary {
  limits: EffectiveLimits;
  usage: {
    monitor: ResourceUsage;
    seat: ResourceUsage;
    statusPage: ResourceUsage;
    /** Metered usage in the current billing period, per metric. */
    metered: Record<string, { used: number; included: number }>;
  };
}

/** Hardcoded FREE defaults — only used if the billing_plans catalog is empty
 *  (it is seeded, so this is a safety net, not the source of truth). */
const FREE_FALLBACK: EffectiveLimits = {
  tier: "FREE",
  planName: "Free",
  monitorLimit: 10,
  seatLimit: 1,
  statusPageLimit: 1,
  smsEnabled: false,
  voiceEnabled: false,
  ssoEnabled: false,
  advancedAnalytics: false,
  customDomainsEnabled: false,
  meteredAllowances: { sms: 0, voice_minutes: 0 },
};

/**
 * Subscription states in which the subscribed plan's limits apply.
 *
 * A subscription row names a plan as soon as checkout starts — before any
 * payment has succeeded — and keeps naming it after payments stop. Only these
 * states mean the plan is being paid for, or is inside Stripe's retry window
 * (PAST_DUE). In every other state (INCOMPLETE, UNPAID, CANCELED) the
 * organization gets the FREE limits, whatever plan the row names.
 *
 * The web app draws the same line in `hasActivePaidSubscription`.
 */
const ENTITLED_STATUSES: ReadonlySet<SubscriptionStatus> = new Set<SubscriptionStatus>([
  "TRIALING",
  "ACTIVE",
  "PAST_DUE",
]);

/** Whether a subscription in `status` confers its plan's limits. */
export function isEntitledStatus(status: SubscriptionStatus | null | undefined): boolean {
  return status != null && ENTITLED_STATUSES.has(status);
}

const RESOURCE_LABEL: Record<LimitedResource, string> = {
  monitor: "monitors",
  seat: "seats",
  statusPage: "status pages",
};

const CAPABILITY_LABEL: Record<Capability, string> = {
  sms: "SMS alerts",
  voice: "voice calls",
  sso: "SSO",
  advancedAnalytics: "advanced analytics",
  customDomains: "custom domains",
};

export interface PlanLimitsService {
  getEffectiveLimits(organizationId: string): Promise<EffectiveLimits>;
  getSummary(organizationId: string): Promise<PlanSummary>;
  countUsage(organizationId: string, resource: LimitedResource): Promise<number>;
  /** Throw payment_required (402) if creating one more `resource` would exceed the plan. */
  assertWithinLimit(organizationId: string, resource: LimitedResource): Promise<void>;
  /** Throw payment_required (402) if the plan does not include `capability`. */
  assertCapability(organizationId: string, capability: Capability): Promise<void>;
  /**
   * Throw payment_required (402) if issuing one more invitation would commit
   * the org past its seat cap. Outstanding invitations count as taken seats.
   */
  assertSeatAvailableForInvite(organizationId: string): Promise<void>;
}

export function createPlanLimitsService(deps: { prisma: PrismaClient }): PlanLimitsService {
  const { prisma } = deps;

  async function getEffectiveLimits(organizationId: string): Promise<EffectiveLimits> {
    const subscription = await prisma.subscription.findUnique({
      where: { organizationId },
      include: { billingPlan: true },
    });

    // A subscription that is not being paid for confers nothing: its plan and
    // any per-subscription override are ignored and the FREE limits apply.
    const entitled = subscription !== null && isEntitledStatus(subscription.status);

    const plan = entitled
      ? (subscription.billingPlan ??
        (await prisma.billingPlan.findUnique({ where: { tier: subscription.plan } })))
      : await prisma.billingPlan.findUnique({ where: { tier: "FREE" } });

    if (!plan) return FREE_FALLBACK;

    return {
      tier: plan.tier,
      planName: plan.name,
      // A per-subscription monitor override (if set) wins over the plan default.
      monitorLimit: (entitled ? subscription.monitorLimit : null) ?? plan.monitorLimit,
      seatLimit: plan.seatLimit,
      statusPageLimit: plan.statusPageLimit,
      smsEnabled: plan.smsEnabled,
      voiceEnabled: plan.voiceEnabled,
      ssoEnabled: plan.ssoEnabled,
      advancedAnalytics: plan.advancedAnalytics,
      customDomainsEnabled: plan.customDomainsEnabled,
      meteredAllowances: (plan.meteredAllowances as Record<string, number> | null) ?? {},
    };
  }

  async function countUsage(organizationId: string, resource: LimitedResource): Promise<number> {
    switch (resource) {
      case "monitor":
        return prisma.monitor.count({ where: { organizationId, deletedAt: null } });
      case "seat":
        return prisma.member.count({ where: { organizationId } });
      case "statusPage":
        return prisma.statusPage.count({ where: { organizationId, deletedAt: null } });
    }
  }

  /**
   * Pending, unexpired invitations hold a seat. Same predicate the org overview
   * already uses, so "5 members, 2 invited" reads the same in both places.
   */
  async function countPendingInvitations(organizationId: string): Promise<number> {
    return prisma.invitation.count({
      where: { organizationId, status: "pending", expiresAt: { gt: new Date() } },
    });
  }

  function limitFor(limits: EffectiveLimits, resource: LimitedResource): number | null {
    switch (resource) {
      case "monitor":
        return limits.monitorLimit;
      case "seat":
        return limits.seatLimit;
      case "statusPage":
        return limits.statusPageLimit;
    }
  }

  async function assertWithinLimit(organizationId: string, resource: LimitedResource): Promise<void> {
    const limits = await getEffectiveLimits(organizationId);
    const limit = limitFor(limits, resource);
    if (limit === null) return; // unlimited
    const used = await countUsage(organizationId, resource);
    if (used >= limit) {
      throw AppError.paymentRequired(
        `Your ${limits.planName} plan allows ${limit} ${RESOURCE_LABEL[resource]}. ` +
          `Upgrade your plan to add more.`,
        { resource, limit, used, tier: limits.tier },
      );
    }
  }

  /**
   * Seat gate for the invite path. Counting outstanding invitations as taken
   * seats is what keeps membership growth safe under concurrency: this is the
   * ONLY operation that raises `members + pendingInvitations`, and accepting
   * an invitation merely converts a pending seat into a member seat, leaving
   * that sum unchanged. So however many invitations are redeemed at once, they
   * can only fill capacity that was already claimed one invite at a time.
   *
   * The residual window is on invite creation itself: this check and Better
   * Auth's insert are not one transaction, so two invites racing for a single
   * remaining seat can both pass. Closing that needs either a reserved-seat
   * column with a DB constraint or a wrapper around Better Auth's adapter —
   * both a larger change than this branch is scoped for.
   */
  async function assertSeatAvailableForInvite(organizationId: string): Promise<void> {
    const limits = await getEffectiveLimits(organizationId);
    if (limits.seatLimit === null) return; // unlimited
    const [members, pending] = await Promise.all([
      countUsage(organizationId, "seat"),
      countPendingInvitations(organizationId),
    ]);
    const committed = members + pending;
    if (committed >= limits.seatLimit) {
      throw AppError.paymentRequired(
        `Your ${limits.planName} plan allows ${limits.seatLimit} ${RESOURCE_LABEL.seat} ` +
          `(${members} in use, ${pending} invited). Upgrade your plan to add more.`,
        {
          resource: "seat",
          limit: limits.seatLimit,
          used: committed,
          members,
          pendingInvitations: pending,
          tier: limits.tier,
        },
      );
    }
  }

  async function assertCapability(organizationId: string, capability: Capability): Promise<void> {
    const limits = await getEffectiveLimits(organizationId);
    const enabled =
      capability === "sms"
        ? limits.smsEnabled
        : capability === "voice"
          ? limits.voiceEnabled
          : capability === "sso"
            ? limits.ssoEnabled
            : capability === "customDomains"
              ? limits.customDomainsEnabled
              : limits.advancedAnalytics;
    if (!enabled) {
      throw AppError.paymentRequired(
        `${CAPABILITY_LABEL[capability]} is not included in your ${limits.planName} plan. ` +
          `Upgrade to enable it.`,
        { capability, tier: limits.tier },
      );
    }
  }

  async function getSummary(organizationId: string): Promise<PlanSummary> {
    const limits = await getEffectiveLimits(organizationId);
    const [monitors, seats, statusPages] = await Promise.all([
      countUsage(organizationId, "monitor"),
      countUsage(organizationId, "seat"),
      countUsage(organizationId, "statusPage"),
    ]);

    const toUsage = (limit: number | null, used: number): ResourceUsage => ({
      limit,
      used,
      remaining: limit === null ? null : Math.max(0, limit - used),
    });

    // Metered usage in the current billing period (calendar month as the
    // period anchor until per-subscription periods are wired into metering).
    const periodStart = startOfMonthUtc();
    const usageByMetric = await prisma.usageRecord.groupBy({
      by: ["metric"],
      where: { organizationId, periodStart: { gte: periodStart } },
      _sum: { quantity: true },
    });
    const metered: Record<string, { used: number; included: number }> = {};
    for (const [metric, included] of Object.entries(limits.meteredAllowances)) {
      metered[metric] = { used: 0, included };
    }
    for (const row of usageByMetric) {
      metered[row.metric] = {
        used: row._sum.quantity ?? 0,
        included: limits.meteredAllowances[row.metric] ?? 0,
      };
    }

    return {
      limits,
      usage: {
        monitor: toUsage(limits.monitorLimit, monitors),
        seat: toUsage(limits.seatLimit, seats),
        statusPage: toUsage(limits.statusPageLimit, statusPages),
        metered,
      },
    };
  }

  return {
    getEffectiveLimits,
    getSummary,
    countUsage,
    assertWithinLimit,
    assertCapability,
    assertSeatAvailableForInvite,
  };
}

/** First instant of the current UTC month — the metering period anchor. */
function startOfMonthUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

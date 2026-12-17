/**
 * The public plans, for the homepage's pricing section.
 *
 * The catalog's source of truth is the seed (packages/db/prisma/seed.ts, PLANS):
 * the database is seeded from it and the API serves it to signed-in users only,
 * so the public homepage cannot fetch it. These rows mirror the seed's public
 * plans (isPublic: true) field for field, and tests/pricing.test.ts reads the
 * seed and fails if they drift. ENTERPRISE is deliberately absent: the seed
 * marks it isPublic: false (no self-serve checkout, limits negotiated).
 */
import type { PlanTier } from "@/lib/billing";

export interface PublicPlan {
  tier: Exclude<PlanTier, "ENTERPRISE">;
  name: string;
  description: string;
  /** USD cents per month. */
  priceCents: number;
  /** null = unlimited. */
  monitorLimit: number | null;
  seatLimit: number | null;
  statusPageLimit: number | null;
  smsEnabled: boolean;
  voiceEnabled: boolean;
  ssoEnabled: boolean;
  advancedAnalytics: boolean;
  customDomainsEnabled: boolean;
}

export const PUBLIC_PLANS: PublicPlan[] = [
  {
    tier: "FREE",
    name: "Free",
    description: "10 monitors, 1 seat, 1 status page.",
    priceCents: 0,
    monitorLimit: 10,
    seatLimit: 1,
    statusPageLimit: 1,
    smsEnabled: false,
    voiceEnabled: false,
    ssoEnabled: false,
    advancedAnalytics: false,
    customDomainsEnabled: false,
  },
  {
    tier: "STARTER",
    name: "Starter",
    description: "50 monitors, 5 seats, Slack/Discord/Webhooks.",
    priceCents: 2900,
    monitorLimit: 50,
    seatLimit: 5,
    statusPageLimit: 1,
    smsEnabled: false,
    voiceEnabled: false,
    ssoEnabled: false,
    advancedAnalytics: false,
    customDomainsEnabled: false,
  },
  {
    tier: "GROWTH",
    name: "Growth",
    description: "250 monitors, 20 seats, SMS alerts, multiple status pages.",
    priceCents: 9900,
    monitorLimit: 250,
    seatLimit: 20,
    statusPageLimit: 10,
    smsEnabled: true,
    voiceEnabled: false,
    ssoEnabled: false,
    advancedAnalytics: false,
    customDomainsEnabled: true,
  },
  {
    tier: "BUSINESS",
    name: "Business",
    description: "Unlimited monitors, voice calls, advanced analytics, SSO.",
    priceCents: 29900,
    monitorLimit: null,
    seatLimit: null,
    statusPageLimit: null,
    smsEnabled: true,
    voiceEnabled: true,
    ssoEnabled: true,
    advancedAnalytics: true,
    customDomainsEnabled: true,
  },
];

/** 2900 → "$29". Whole dollars only; a catalog price with cents would show them. */
export function formatPlanPrice(priceCents: number): string {
  const dollars = priceCents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

export interface PlanLimit {
  /** What is counted, as the card labels it. */
  unit: "Monitors" | "Seats" | "Status pages";
  /** "10", or "Unlimited" where the catalog has no limit. */
  value: string;
}

/** The plan's three hard limits, each with its unit, in a fixed order across every card. */
export function planLimits(plan: PublicPlan): PlanLimit[] {
  const shown = (limit: number | null) => (limit === null ? "Unlimited" : String(limit));
  return [
    { unit: "Monitors", value: shown(plan.monitorLimit) },
    { unit: "Seats", value: shown(plan.seatLimit) },
    { unit: "Status pages", value: shown(plan.statusPageLimit) },
  ];
}

export interface PlanFeature {
  label: string;
  included: boolean;
}

/**
 * The capabilities a buyer compares, in a fixed order across every card.
 *
 * Only custom status-page domains are listed. The catalog's SMS, voice-call,
 * SSO and advanced-analytics flags stay in PUBLIC_PLANS, matching the seed,
 * but are deliberately left off the public homepage: the worker has no SMS or
 * voice transport (UNDELIVERABLE_TYPES in lib/alert-channels.ts), and nothing
 * yet reads the SSO or advanced-analytics flags.
 */
export function planCapabilities(plan: PublicPlan): PlanFeature[] {
  return [{ label: "Custom status-page domains", included: plan.customDomainsEnabled }];
}

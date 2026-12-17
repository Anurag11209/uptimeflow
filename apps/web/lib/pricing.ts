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

/** (10, "monitor") → "10 monitors"; (1, "seat") → "1 seat"; (null, …) → "Unlimited monitors". */
export function limitLabel(limit: number | null, noun: string): string {
  if (limit === null) return `Unlimited ${noun}s`;
  return `${limit} ${noun}${limit === 1 ? "" : "s"}`;
}

export interface PlanFeature {
  label: string;
  included: boolean;
}

/** The capability flags a buyer compares, in a fixed order across every card. */
export function planFeatures(plan: PublicPlan): PlanFeature[] {
  return [
    { label: limitLabel(plan.monitorLimit, "monitor"), included: true },
    { label: limitLabel(plan.seatLimit, "seat"), included: true },
    { label: limitLabel(plan.statusPageLimit, "status page"), included: true },
    { label: "Custom status-page domains", included: plan.customDomainsEnabled },
    { label: "SMS alerts", included: plan.smsEnabled },
    { label: "Voice-call alerts", included: plan.voiceEnabled },
    { label: "Advanced analytics", included: plan.advancedAnalytics },
    { label: "SSO", included: plan.ssoEnabled },
  ];
}

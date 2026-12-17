import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_PLANS, formatPlanPrice, planCapabilities, planLimits } from "../lib/pricing";

/**
 * The homepage's prices are a copy of the seeded catalog, because the public
 * page cannot call the authenticated /plans endpoint. A copy can drift, so this
 * reads the seed itself and holds every public field to it.
 */
const SEED = readFileSync(
  fileURLToPath(new URL("../../../packages/db/prisma/seed.ts", import.meta.url)),
  "utf8",
);

const FIELDS = [
  "name",
  "description",
  "priceCents",
  "monitorLimit",
  "seatLimit",
  "statusPageLimit",
  "smsEnabled",
  "voiceEnabled",
  "ssoEnabled",
  "advancedAnalytics",
  "customDomainsEnabled",
  "isPublic",
] as const;

/** Each `{ tier: "X", … }` block of the seed's PLANS array, as plain values. */
function seedPlans(): Record<string, Record<string, unknown>> {
  const body = SEED.slice(
    SEED.indexOf("const PLANS"),
    SEED.indexOf("];", SEED.indexOf("const PLANS")),
  );
  const blocks = body.split(/\n\s*\{\s*\n\s*tier: /).slice(1);
  expect(blocks.length, "seed PLANS blocks").toBeGreaterThan(0);
  return Object.fromEntries(
    blocks.map((block) => {
      const tier = JSON.parse(block.slice(0, block.indexOf(",")));
      const fields = Object.fromEntries(
        FIELDS.map((f) => {
          const m = block.match(new RegExp(`\\n\\s*${f}: (.+?),\\n`));
          expect(m, `${tier}.${f} in seed`).not.toBeNull();
          return [f, JSON.parse(m![1]!)];
        }),
      );
      return [tier, fields];
    }),
  );
}

describe("PUBLIC_PLANS", () => {
  const seed = seedPlans();

  it("lists exactly the seed's public plans, in its order", () => {
    const publicTiers = Object.entries(seed)
      .filter(([, p]) => p.isPublic === true)
      .map(([tier]) => tier);
    expect(PUBLIC_PLANS.map((p) => p.tier)).toEqual(publicTiers);
    expect(publicTiers).not.toContain("ENTERPRISE");
  });

  it("matches the seed field for field", () => {
    for (const plan of PUBLIC_PLANS) {
      const { isPublic: _ignored, ...expected } = seed[plan.tier]!;
      const { tier: _tier, ...actual } = plan;
      expect(actual, plan.tier).toEqual(expected);
    }
  });
});

describe("display helpers", () => {
  it("formats whole-dollar and fractional prices", () => {
    expect(formatPlanPrice(0)).toBe("$0");
    expect(formatPlanPrice(2900)).toBe("$29");
    expect(formatPlanPrice(1999)).toBe("$19.99");
  });

  it("states each plan's limits with their units, and names unlimited ones", () => {
    const plan = (tier: string) => PUBLIC_PLANS.find((p) => p.tier === tier)!;
    expect(planLimits(plan("FREE"))).toEqual([
      { unit: "Monitors", value: "10" },
      { unit: "Seats", value: "1" },
      { unit: "Status pages", value: "1" },
    ]);
    expect(planLimits(plan("BUSINESS")).map((l) => l.value)).toEqual([
      "Unlimited",
      "Unlimited",
      "Unlimited",
    ]);
    // The same units in the same order on every card, so plans compare row by row.
    for (const p of PUBLIC_PLANS) {
      expect(planLimits(p).map((l) => l.unit)).toEqual(["Monitors", "Seats", "Status pages"]);
    }
  });

  it("lists the same capabilities in the same order on every card", () => {
    const labels = PUBLIC_PLANS.map((p) => planCapabilities(p).map((f) => f.label));
    for (const l of labels) expect(l).toEqual(labels[0]);
    // Custom domains only: SMS, voice-call, SSO and advanced-analytics rows
    // are kept off the public homepage, though the catalog still has the flags.
    expect(labels[0]).toEqual(["Custom status-page domains"]);
    expect(PUBLIC_PLANS.map((p) => planCapabilities(p)[0]!.included)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    const business = planCapabilities(PUBLIC_PLANS.find((p) => p.tier === "BUSINESS")!);
    expect(business.every((f) => f.included)).toBe(true);
    const free = planCapabilities(PUBLIC_PLANS.find((p) => p.tier === "FREE")!);
    expect(free.some((f) => f.included)).toBe(false);
  });
});

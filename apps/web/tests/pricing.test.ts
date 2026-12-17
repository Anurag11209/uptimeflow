import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_PLANS, formatPlanPrice, limitLabel, planFeatures } from "../lib/pricing";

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

  it("pluralises limits and names unlimited ones", () => {
    expect(limitLabel(1, "seat")).toBe("1 seat");
    expect(limitLabel(10, "monitor")).toBe("10 monitors");
    expect(limitLabel(null, "status page")).toBe("Unlimited status pages");
  });

  it("lists the same features in the same order on every card", () => {
    const labels = PUBLIC_PLANS.map((p) =>
      planFeatures(p)
        .slice(3)
        .map((f) => f.label),
    );
    for (const l of labels) expect(l).toEqual(labels[0]);
    const business = planFeatures(PUBLIC_PLANS.find((p) => p.tier === "BUSINESS")!);
    expect(business.every((f) => f.included)).toBe(true);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRAND_MARK_POINTS } from "../components/brand-mark";

/**
 * The logo mark is drawn twice: `.uf-mark` clips a box in CSS (homepage, auth
 * pages, setup guide) and <BrandMark> draws an SVG (dashboard header and the
 * Overview icon). Nothing but this test keeps the two outlines the same.
 */
describe("brand mark", () => {
  it("has the outline that .uf-mark clips in home.css", () => {
    const css = readFileSync(new URL("../app/home.css", import.meta.url), "utf8");
    const rule = /\.uf-mark \{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(rule).toMatch(/width: 1\.65rem;/);
    expect(rule).toMatch(/height: 1\.6rem;/);
    const polygon = /clip-path: polygon\(([^)]*)\)/.exec(rule)?.[1] ?? "";
    // Percentages of a 1.65rem × 1.6rem box, onto the SVG's 33 × 32 viewBox.
    const fromCss = polygon.split(",").map((pair) => {
      const [x = "", y = ""] = pair.trim().split(/\s+/);
      return [(parseFloat(x) * 33) / 100, (parseFloat(y) * 32) / 100];
    });
    const fromSvg = BRAND_MARK_POINTS.split(" ").map((pair) => pair.split(",").map(Number));

    expect(fromCss).toHaveLength(13);
    expect(fromSvg).toHaveLength(fromCss.length);
    fromSvg.forEach((point, i) => {
      expect(point[0]).toBeCloseTo(fromCss[i]![0]!, 6);
      expect(point[1]).toBeCloseTo(fromCss[i]![1]!, 6);
    });
  });
});

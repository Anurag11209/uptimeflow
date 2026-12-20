import { cn } from "@/lib/utils";

/**
 * The Uptime Flow logo mark, as an SVG that scales to whatever box it is given.
 *
 * The outline is the one `.uf-mark` draws with `clip-path` in app/home.css: the
 * same thirteen points, taken from percentages of that rule's 1.65rem × 1.6rem
 * box onto a 33 × 32 viewBox. Change one and change the other.
 *
 * The viewBox keeps its proportions, so the mark is never stretched to fit — in
 * a square icon box it is drawn full width and centred. It fills with
 * `currentColor`, so it takes the text colour of whatever it sits in.
 */
export const BRAND_MARK_POINTS =
  "0,20.8 6.27,20.8 13.2,5.12 18.81,20.16 23.43,10.88 26.73,17.92 33,17.92 31.35,23.04 23.76,23.04 18.81,32 12.87,17.28 9.24,25.92 0,25.92";

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 33 32"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      data-brand-mark=""
      className={cn("shrink-0", className)}
    >
      <polygon points={BRAND_MARK_POINTS} />
    </svg>
  );
}

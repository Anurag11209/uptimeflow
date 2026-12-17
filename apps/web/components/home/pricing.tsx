import { Check, Minus } from "lucide-react";
import { ButtonLink } from "@/components/ui/button-link";
import { PUBLIC_PLANS, formatPlanPrice, planFeatures } from "@/lib/pricing";
import { cn } from "@/lib/utils";

/**
 * The homepage's pricing section: the public plans from lib/pricing.ts, which
 * mirrors the seeded catalog. No plan is singled out as "popular" — nothing in
 * the catalog says one is. Every plan starts at sign-up: a new organization's
 * subscription defaults to FREE, and paid plans are chosen in Billing.
 */
export function Pricing() {
  return (
    <section
      id="pricing"
      aria-labelledby="pricing-heading"
      className="mx-auto w-full max-w-6xl scroll-mt-20 px-4 pb-20 sm:px-6"
    >
      <div className="max-w-2xl">
        <p className="font-[family-name:var(--font-mono)] text-xs uppercase tracking-wider text-brand">
          Pricing
        </p>
        <h2
          id="pricing-heading"
          className="mt-2 font-[family-name:var(--font-display)] text-2xl font-semibold tracking-tight text-text sm:text-3xl"
        >
          Start free, upgrade as your fleet grows
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          Monthly prices in US dollars. Every organization starts on Free; upgrade or downgrade from
          Billing once you&apos;re signed in.
        </p>
      </div>

      <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {PUBLIC_PLANS.map((plan) => (
          <li
            key={plan.tier}
            className="flex flex-col rounded-lg border border-line-soft bg-panel p-5 sm:p-6"
          >
            <h3 className="font-[family-name:var(--font-display)] text-base font-semibold text-text">
              {plan.name}
            </h3>
            <p className="mt-3 flex items-baseline gap-1">
              <span className="font-[family-name:var(--font-display)] text-3xl font-semibold tabular-nums text-text">
                {formatPlanPrice(plan.priceCents)}
              </span>
              <span className="text-sm text-muted">/ month</span>
            </p>
            <p className="mt-2 min-h-[2.5rem] text-xs leading-relaxed text-muted">
              {plan.description}
            </p>

            <ul className="mt-5 flex-1 space-y-2 border-t border-line-soft pt-5">
              {planFeatures(plan).map((f) => (
                <li
                  key={f.label}
                  className={cn(
                    "flex items-start gap-2 text-sm",
                    f.included ? "text-text" : "text-muted",
                  )}
                >
                  {f.included ? (
                    <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-up" />
                  ) : (
                    <Minus aria-hidden className="mt-0.5 size-4 shrink-0 text-muted/70" />
                  )}
                  <span>
                    {f.label}
                    {f.included ? null : <span className="sr-only"> (not included)</span>}
                  </span>
                </li>
              ))}
            </ul>

            <ButtonLink
              href="/sign-up"
              variant={plan.priceCents === 0 ? "primary" : "secondary"}
              className="mt-6 w-full"
            >
              {plan.priceCents === 0 ? "Start free" : `Get started`}
            </ButtonLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

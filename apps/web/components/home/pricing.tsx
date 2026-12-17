import { Check, Minus } from "lucide-react";
import { PUBLIC_PLANS, formatPlanPrice, planCapabilities, planLimits } from "@/lib/pricing";

/**
 * The homepage's pricing section: the public plans from lib/pricing.ts, which
 * mirrors the seeded catalog. No plan is singled out as "popular" — nothing in
 * the catalog says one is. Every plan starts at sign-up: a new organization's
 * subscription defaults to FREE, and paid plans are chosen in Billing.
 *
 * Each card states its three limits with their units, then whether it includes
 * custom status-page domains (planCapabilities), so plans compare row by row.
 * Styles: app/home.css.
 */
export function Pricing() {
  return (
    <section id="pricing" className="uf-section" aria-labelledby="pricing-heading">
      <div className="uf-wrap">
        <div className="uf-section-intro">
          <div>
            <p className="uf-category">Pricing</p>
            <h2 id="pricing-heading">Start free, upgrade as your fleet grows</h2>
          </div>
          <div>
            <p className="uf-section-lede">
              Monthly prices in US dollars. Every organization starts on Free; upgrade or
              downgrade from Billing once you&apos;re signed in.
            </p>
          </div>
        </div>

        <ul className="uf-plans">
          {PUBLIC_PLANS.map((plan) => {
            const free = plan.priceCents === 0;
            return (
              <li key={plan.tier} className="uf-plan">
                <h3 id={`plan-${plan.tier}`}>{plan.name}</h3>
                <p className="uf-plan-price">
                  <strong>{formatPlanPrice(plan.priceCents)}</strong>
                  <span>/ month</span>
                </p>

                <dl className="uf-plan-limits">
                  {planLimits(plan).map((limit) => (
                    <div key={limit.unit}>
                      <dt>{limit.unit}</dt>
                      <dd>{limit.value}</dd>
                    </div>
                  ))}
                </dl>

                <ul className="uf-plan-features">
                  {planCapabilities(plan).map((f) => (
                    <li key={f.label} data-included={f.included}>
                      {f.included ? <Check aria-hidden /> : <Minus aria-hidden />}
                      <span>
                        {f.label}
                        {f.included ? null : <span className="sr-only"> (not included)</span>}
                      </span>
                    </li>
                  ))}
                </ul>

                <a
                  className={free ? "uf-button uf-button-primary" : "uf-button uf-button-secondary"}
                  href="/sign-up"
                  aria-describedby={`plan-${plan.tier}`}
                >
                  {free ? "Start free" : "Get started"}
                </a>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

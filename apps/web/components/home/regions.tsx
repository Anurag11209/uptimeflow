import { DEMO_INCIDENT, DEMO_REGION_CHECKS } from "@/lib/demo-tour";

/**
 * "See how your service responds": what one check records, shown
 * as the demo's Public API checked from three regions. The cards are fixed
 * samples (lib/demo-tour.ts) and say so in the lede above them, next to the
 * figures, beside the indicator and under the cards. They are not a list of
 * the regions a deployment serves (the worker serves only PROBE_REGIONS,
 * NA_EAST unless set), so the copy names no locations as available and
 * promises no comparison of live regions.
 *
 * Every claim here is what the product does today: a check records the
 * region it ran from, its result, HTTP status and response time
 * (CheckResult), each monitor picks its probe regions, and the shortest
 * interval the monitor form offers is 30 seconds. Styles: app/home.css.
 */
export function Regions() {
  return (
    <section id="regions" className="uf-section" aria-labelledby="regions-heading">
      <div className="uf-wrap">
        <div className="uf-section-intro">
          <div>
            <p className="uf-category">Monitoring</p>
            <h2 id="regions-heading">See how your service responds.</h2>
          </div>
          <div>
            <p className="uf-section-lede">
              Each check requests your website or API, times the response and records the result
              with the region it ran from. Checks run as often as every 30 seconds.
            </p>
            <p className="uf-section-lede">
              The regional comparison below uses sample data to show what each check records.
            </p>
          </div>
        </div>

        <div className="uf-probes">
          <div className="uf-probes-head">
            <h3>
              {DEMO_INCIDENT.monitor}
              <span className="uf-badge">Sample data</span>
            </h3>
            {/* A fixed indicator, not a live check: it says so itself. */}
            <p className="uf-probes-status">
              <span className="uf-dot" aria-hidden="true" />
              <span>
                <span className="uf-probes-sample">Sample status</span>
                <span> · </span>
                <span>All probe regions operational</span>
              </span>
            </p>
          </div>

          <ul className="uf-probe-list">
            {DEMO_REGION_CHECKS.map((check) => (
              <li key={check.region} className="uf-probe">
                <dl>
                  <div className="uf-probe-where">
                    <dt>Location</dt>
                    <dd>{check.label}</dd>
                  </div>
                  <div className="uf-probe-time">
                    <dt>Response time</dt>
                    <dd className="uf-probe-ms">
                      {check.responseMs}
                      <small> ms</small>
                    </dd>
                  </div>
                  <div className="uf-probe-state">
                    <dt>Result</dt>
                    <dd className="uf-probe-result">
                      <span className="uf-dot" aria-hidden="true" />
                      Up · HTTP {check.statusCode}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>

          <p className="uf-footnote">
            Sample checks for illustration, not live measurements or a list of available regions.
          </p>
        </div>
      </div>
    </section>
  );
}

import type { CSSProperties, ReactNode } from "react";
import { DemoTabs, type DemoView } from "@/components/home/demo-tabs";
import {
  DEMO_CHART_MAX_MS,
  DEMO_HOURLY_MEDIAN_MS,
  DEMO_INCIDENT,
  DEMO_MONITORS,
  DEMO_STATUS_UPDATE,
  DEMO_TIMELINE,
  type DemoViewId,
  availabilityPct,
  countWord,
  hourLabel,
  latencyStory,
} from "@/lib/demo-tour";

const TAB_ICON = (shape: ReactNode) => <svg viewBox="0 0 24 24">{shape}</svg>;

function MonitoringView() {
  const story = latencyStory();
  const monitors = DEMO_MONITORS.length;
  return (
    <>
      <div className="uf-view-heading">
        <h2>Monitoring overview</h2>
        <span>Last 24 hours</span>
      </div>
      <div className="uf-metrics">
        <div>
          <span>Monitors up</span>
          <strong>
            {monitors} <small>/ {monitors}</small>
          </strong>
        </div>
        <div>
          <span>Availability</span>
          <strong>
            {availabilityPct()}
            <small>%</small>
          </strong>
        </div>
        <div>
          <span>Incidents</span>
          <strong>
            1 <small className="uf-metric-note">resolved</small>
          </strong>
        </div>
      </div>
      <div className="uf-paper uf-graph">
        <div className="uf-card-heading">
          <h3>API response time</h3>
          <span>Hourly median · ms</span>
        </div>
        <div className="uf-plot" role="img" aria-label={story.summary}>
          <div className="uf-ticks">
            <span>{DEMO_CHART_MAX_MS}</span>
            <span>{DEMO_CHART_MAX_MS / 2}</span>
            <span>0</span>
          </div>
          <div className="uf-bars">
            {DEMO_HOURLY_MEDIAN_MS.map((ms, hour) => (
              <i
                key={hour}
                className={hour === story.peakHour ? "uf-peak" : undefined}
                style={{ "--bar": `${(ms / DEMO_CHART_MAX_MS) * 100}%` } as CSSProperties}
                title={`${hourLabel(hour)} UTC · ${ms} ms`}
              />
            ))}
          </div>
          <div className="uf-times">
            {[0, 6, 12, 18, 23].map((hour) => (
              <span key={hour}>{hourLabel(hour)}</span>
            ))}
          </div>
        </div>
      </div>
      <p className="uf-service-summary">
        <span className="uf-dot" aria-hidden="true" />
        All {countWord(monitors)} monitors are back online
      </p>
    </>
  );
}

function IncidentView() {
  return (
    <>
      <div className="uf-view-heading">
        <h2>Incident timeline</h2>
        <span>Today · UTC</span>
      </div>
      <div className="uf-paper uf-incident-head">
        <div>
          <span className="uf-kicker">{DEMO_INCIDENT.monitor}</span>
          <h3>{DEMO_INCIDENT.title}</h3>
        </div>
        <span className="uf-tag">Resolved</span>
      </div>
      <ol className="uf-timeline">
        {DEMO_TIMELINE.map((step) => (
          <li key={step.at}>
            <time>{step.at}</time>
            <div>
              <strong>{step.title}</strong>
              <p>{step.detail}</p>
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

function StatusPageView() {
  return (
    <>
      <div className="uf-view-heading">
        <h2>Public status page</h2>
        <span>Customer view</span>
      </div>
      <div className="uf-health">
        <span className="uf-health-icon" aria-hidden="true">
          ✓
        </span>
        <div>
          <strong>All systems operational</strong>
          <p>Latest update at {DEMO_STATUS_UPDATE.at} UTC</p>
        </div>
      </div>
      <ul className="uf-paper uf-services">
        {DEMO_MONITORS.map((name) => (
          <li key={name}>
            <strong>{name}</strong>
            <span>
              <i className="uf-dot" aria-hidden="true" />
              Operational
            </span>
          </li>
        ))}
      </ul>
      <div className="uf-public-update">
        <strong>{DEMO_STATUS_UPDATE.title}</strong>
        <p>{DEMO_STATUS_UPDATE.body}</p>
      </div>
    </>
  );
}

// Ids are DEMO_VIEW_IDS (lib/demo-tour.ts), in the same order: links name them.
const VIEWS: (DemoView & { id: DemoViewId })[] = [
  {
    id: "monitors",
    label: "Monitoring",
    icon: TAB_ICON(<path d="M2 13h5l3-8 4 14 3-8 2 2h3" />),
    content: <MonitoringView />,
  },
  {
    id: "incident",
    label: "Incident timeline",
    icon: TAB_ICON(
      <>
        <circle cx="7" cy="5" r="2" />
        <circle cx="7" cy="18" r="2" />
        <path d="M7 7v9m2-11h10M9 18h10m-6-7h6" />
      </>,
    ),
    content: <IncidentView />,
  },
  {
    id: "status",
    label: "Status page",
    icon: TAB_ICON(
      <>
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        <path d="M3 9h18m-14 5h3l1.5-2 2 4 1.5-2h2" />
      </>,
    ),
    content: <StatusPageView />,
  },
];

/**
 * The homepage hero and product tour, as in the approved prototype: the
 * headline beside a dashboard on desktop (below it on narrow screens), and
 * three views of one sample incident to switch between. `view` is the one a
 * link opened (app/page.tsx); Monitoring otherwise. Styles: app/home.css.
 */
export function ProductTour({ view }: { view?: DemoViewId }) {
  return (
    <section className="uf-tour" id="product-tour" aria-labelledby="hero-heading">
      <div className="uf-tour-wrap">
        <DemoTabs
          views={VIEWS}
          initial={view}
          intro={
            <div className="uf-intro">
              <p className="uf-category">Uptime monitoring &amp; incident management</p>
              <h1 id="hero-heading">
                From alert
                <br /> to <em>all clear.</em>
              </h1>
              <p className="uf-lede">
                Monitor your websites and APIs, alert the right person when a service goes down, and
                keep customers updated as it recovers.
              </p>
              <a className="uf-primary" href="/sign-up">
                Start monitoring
              </a>
            </div>
          }
        />
      </div>
    </section>
  );
}

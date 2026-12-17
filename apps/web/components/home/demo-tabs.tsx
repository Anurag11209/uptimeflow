"use client";

import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type DemoView = {
  id: string;
  label: string;
  icon: ReactNode;
  content: ReactNode;
};

const ARROWS: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (i, n) => (i + 1) % n,
  ArrowLeft: (i, n) => (i + n - 1) % n,
  Home: () => 0,
  End: (_, n) => n - 1,
};

/**
 * The tour's interactive part: the tablet showing one view at a time, and the
 * "Explore the demo" tabs that pick it. A WAI-ARIA tab set — click or tap a
 * tab, or move between them with the arrow keys, Home and End (selection
 * follows focus, as in the prototype). Each view is focusable; it sits above
 * the tabs, so Shift+Tab from a tab reaches it.
 *
 * The views themselves render on the server and arrive as `content`; only the
 * selection lives here. "Sample workspace" sits in the screen's top bar, above
 * every view. Without JavaScript the Monitoring view shows and the tabs do
 * nothing.
 */
export function DemoTabs({ intro, views }: { intro: ReactNode; views: DemoView[] }) {
  const [selected, setSelected] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const move = ARROWS[event.key];
    if (!move) return;
    event.preventDefault();
    const next = move(index, views.length);
    setSelected(next);
    tabs.current[next]?.focus();
  };

  return (
    <>
      <div className="uf-exhibit">
        {intro}
        <div className="uf-studio" role="group" aria-label="Interactive dashboard example">
          <div className="uf-desk-shadow" aria-hidden="true" />
          <div className="uf-stand" aria-hidden="true" />
          <div className="uf-tablet">
            <div className="uf-screen">
              <div className="uf-screen-top">
                <div className="uf-screen-brand">
                  <span className="uf-mark" aria-hidden="true" />
                  Uptime Flow
                </div>
                <span className="uf-sample">Sample workspace</span>
              </div>
              {views.map((view, index) => (
                <div
                  key={view.id}
                  className="uf-view"
                  id={`view-${view.id}`}
                  role="tabpanel"
                  aria-labelledby={`tab-${view.id}`}
                  tabIndex={0}
                  hidden={index !== selected}
                >
                  {view.content}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <section className="uf-selector" aria-labelledby="tour-heading">
        <h2 id="tour-heading">Explore the demo</h2>
        <div className="uf-tabs" role="tablist" aria-label="Dashboard views">
          {views.map((view, index) => (
            <button
              key={view.id}
              ref={(el) => {
                tabs.current[index] = el;
              }}
              type="button"
              id={`tab-${view.id}`}
              role="tab"
              aria-selected={index === selected}
              aria-controls={`view-${view.id}`}
              tabIndex={index === selected ? 0 : -1}
              onClick={() => setSelected(index)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <span className="uf-tab-icon" aria-hidden="true">
                {view.icon}
              </span>
              <span>{view.label}</span>
            </button>
          ))}
        </div>
      </section>
    </>
  );
}

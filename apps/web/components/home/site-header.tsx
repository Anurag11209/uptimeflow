"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { ThemeSwitch } from "@/components/home/theme-switch";
import { demoViewHref } from "@/lib/demo-tour";
import type { ThemeSetting } from "@/lib/theme";

const REPO = "https://github.com/uptime-flow/uptimeflow";

type NavLink = { label: string; href: string; icon?: ReactNode };
type NavGroup = { label: string; links: NavLink[] };

const icon = (shape: ReactNode) => (
  <span className="uf-icon" aria-hidden="true">
    <svg viewBox="0 0 24 24">{shape}</svg>
  </span>
);

/**
 * The approved navigation, in order. Every destination is public, so no link
 * here sends a signed-out visitor to sign in. Each product link opens the
 * homepage's demo on its view (demoViewHref: app/page.tsx selects the view in
 * the server render, so it works without JavaScript too). Integrations goes
 * to the section listing the alert channels, as no public page covers
 * integrations yet. Pricing stays on the homepage's own pricing section, and
 * the docs live in the repository.
 */
const NAV: (NavLink | NavGroup)[] = [
  {
    label: "Platform",
    links: [
      {
        label: "Uptime monitoring",
        href: demoViewHref("monitors"),
        icon: icon(<path d="M2 13h5l3-8 4 15 3-9 2 2h3" />),
      },
      {
        label: "Incident management",
        href: demoViewHref("incident"),
        icon: icon(<path d="M18 10a6 6 0 0 0-12 0c0 5-2 6-2 7h16c0-1-2-2-2-7ZM10 20h4" />),
      },
      {
        label: "Status pages",
        href: demoViewHref("status"),
        icon: icon(
          <>
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path d="M3 9h18m-14 5h4" />
          </>,
        ),
      },
    ],
  },
  { label: "Documentation", href: `${REPO}/tree/main/docs` },
  { label: "Pricing", href: "#pricing" },
  { label: "Incidents", href: demoViewHref("incident") },
  { label: "Integrations", href: "#alerts" },
  {
    label: "Resources",
    links: [
      { label: "API reference", href: `${REPO}/blob/main/docs/openapi.yaml` },
      { label: "Deployment guide", href: `${REPO}/blob/main/docs/deployment.md` },
      { label: "Security overview", href: `${REPO}/blob/main/docs/security.md` },
    ],
  },
  { label: "Status pages", href: demoViewHref("status") },
];

function NavEntries() {
  return NAV.map((entry) =>
    "links" in entry ? (
      <details key={entry.label} className="uf-item">
        <summary className="uf-link">
          {entry.label}
          <span className="uf-chevron" aria-hidden="true" />
        </summary>
        <div className="uf-pop">
          {entry.links.map((link) => (
            <a key={link.href} href={link.href}>
              {link.icon}
              {link.label}
            </a>
          ))}
        </div>
      </details>
    ) : (
      <a key={entry.label} className="uf-link" href={entry.href}>
        {entry.label}
      </a>
    ),
  );
}

/**
 * The homepage header, laid out as in the approved prototype (styles in
 * app/home.css): brand, navigation, then Light/Dark, Sign in and Sign up at the
 * top right. At 69rem and below the navigation and Sign in move into the menu.
 *
 * The dropdowns and the menu are <details>, so each opens and closes without
 * JavaScript. Once hydrated, the effect below adds what the prototype does:
 * only one open at a time, closed by a tap outside, by Escape (focus returns
 * to its button), by tabbing away, by following a link, or by the window
 * widening past the menu breakpoint.
 */
export function SiteHeader({ theme }: { theme: ThemeSetting }) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const header = ref.current;
    if (!header) return;
    const openOnes = () => [...header.querySelectorAll<HTMLDetailsElement>("details[open]")];
    const close = (details: HTMLDetailsElement) => {
      details.open = false;
    };

    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (target instanceof Element && target.closest("a") && header.contains(target)) {
        openOnes().forEach(close);
        return;
      }
      for (const details of openOnes()) if (!details.contains(target)) close(details);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Innermost first: a dropdown inside the open menu closes before the menu.
      const innermost = openOnes().at(-1);
      if (!innermost) return;
      close(innermost);
      innermost.querySelector("summary")?.focus();
    };
    const onFocusOut = (event: FocusEvent) => {
      // Focus went nowhere focusable (a press on plain content): onClick decides.
      const next = event.relatedTarget;
      if (!(next instanceof Node)) return;
      for (const details of openOnes()) {
        if (details.contains(next)) continue;
        // A press on a link moves focus before the press ends. Collapsing a
        // group in the open menu then would slide the links below it out from
        // under the pointer, and the click would miss. So while focus stays in
        // the menu its groups stay open; following a link closes everything.
        if (details.parentElement?.closest("details")?.contains(next)) continue;
        close(details);
      }
    };
    const narrow = window.matchMedia("(max-width: 69rem)");
    const onBreakpoint = () => openOnes().forEach(close);

    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKeyDown);
    header.addEventListener("focusout", onFocusOut);
    narrow.addEventListener("change", onBreakpoint);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKeyDown);
      header.removeEventListener("focusout", onFocusOut);
      narrow.removeEventListener("change", onBreakpoint);
    };
  }, []);

  return (
    <header ref={ref} className="uf-header">
      <div className="uf-bar">
        <a className="uf-brand" href="/" aria-label="Uptime Flow home">
          <span className="uf-mark" aria-hidden="true" />
          <span>Uptime Flow</span>
        </a>

        <nav className="uf-nav" aria-label="Main navigation">
          <NavEntries />
        </nav>

        <div className="uf-account">
          <ThemeSwitch initial={theme} />
          <a className="uf-signin" href="/sign-in">
            Sign in
          </a>
          <a className="uf-signup" href="/sign-up">
            Sign up
          </a>
          <details className="uf-menu-wrap">
            <summary className="uf-menu" aria-label="Menu" />
            <nav className="uf-sheet" aria-label="Main navigation">
              <NavEntries />
              <a className="uf-link uf-sheet-signin" href="/sign-in">
                Sign in
              </a>
            </nav>
          </details>
        </div>
      </div>
    </header>
  );
}

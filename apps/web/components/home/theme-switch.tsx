"use client";

import { useState, useSyncExternalStore, type MouseEvent } from "react";
import { themeCookie, type ThemeChoice, type ThemeSetting } from "@/lib/theme";

const LIGHT_QUERY = "(prefers-color-scheme: light)";

function subscribeToSystem(onChange: () => void) {
  const query = window.matchMedia(LIGHT_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
const systemTheme = (): ThemeChoice => (window.matchMedia(LIGHT_QUERY).matches ? "light" : "dark");
/** The server cannot see the visitor's system setting. */
const systemThemeOnServer = (): ThemeChoice | null => null;

const MODES = [
  {
    mode: "light",
    label: "Light mode",
    icon: (
      <>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </>
    ),
  },
  {
    mode: "dark",
    label: "Dark mode",
    icon: <path d="M20.5 13.2A8.8 8.8 0 0 1 10.8 3.5a8.8 8.8 0 1 0 9.7 9.7Z" />,
  },
] as const;

/**
 * The header's two Light/Dark buttons.
 *
 * The page follows the system setting until a button is pressed (lib/theme.ts).
 * Pressing one sets `data-theme` on the page root and saves the cookie, so the
 * change is instant and survives a reload; the system setting no longer
 * applies after that. Each button is also a submit button for the form, which
 * is the fallback before hydration or without JavaScript: POST /theme stores
 * the choice and reloads the page in it.
 *
 * `aria-pressed` marks the theme on screen. While following the system the
 * server can't know which that is, so it leaves the attribute off and CSS
 * highlights the right button (home.css); the browser fills it in on hydration
 * and keeps it current if the system setting changes.
 */
export function ThemeSwitch({ initial }: { initial: ThemeSetting }) {
  const [choice, setChoice] = useState<ThemeChoice | null>(initial === "system" ? null : initial);
  const system = useSyncExternalStore(subscribeToSystem, systemTheme, systemThemeOnServer);
  const shown = choice ?? system;

  function choose(event: MouseEvent<HTMLButtonElement>, mode: ThemeChoice) {
    event.preventDefault();
    document.querySelector("[data-theme-root]")?.setAttribute("data-theme", mode);
    document.cookie = themeCookie(mode, window.location.protocol === "https:");
    setChoice(mode);
  }

  return (
    <form
      method="post"
      action="/theme"
      role="group"
      aria-label="Color theme"
      className="uf-appearance"
    >
      {MODES.map(({ mode, label, icon }) => (
        <button
          key={mode}
          type="submit"
          name="theme"
          value={mode}
          data-mode={mode}
          aria-pressed={shown === null ? undefined : shown === mode}
          aria-label={label}
          title={label}
          onClick={(event) => choose(event, mode)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {icon}
          </svg>
        </button>
      ))}
    </form>
  );
}

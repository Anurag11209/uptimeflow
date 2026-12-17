/**
 * Light/dark theme for the marketing homepage, carried into /sign-in and
 * /sign-up (components/auth/account-shell.tsx reads the same cookie).
 *
 * Until a visitor picks one, the page follows the system setting: app/page.tsx
 * renders `data-theme="system"` and globals.css applies the light tokens under
 * `prefers-color-scheme: light`. That needs no script before paint (which the
 * nonce CSP would otherwise have to accommodate) and never flashes the wrong
 * theme.
 *
 * Pressing Light or Dark stores the choice in a cookie rather than
 * localStorage, so the SERVER renders it on every later visit. The switch
 * writes the cookie in the browser; without JavaScript its form POSTs to
 * /theme, which sets the same cookie server-side. Only the homepage, sign-in
 * and sign-up read it — the dashboard and the other auth pages stay dark.
 */
export type ThemeChoice = "light" | "dark";

/** What the homepage renders as `data-theme`: a choice, or the system setting. */
export type ThemeSetting = ThemeChoice | "system";

export const THEME_COOKIE = "uf-theme";
export const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** A stored or submitted choice; anything else (missing, tampered, stale) is none. */
export function parseThemeChoice(value: unknown): ThemeChoice | null {
  return value === "light" || value === "dark" ? value : null;
}

/** The setting for a request: the visitor's choice if they made one, else the system's. */
export function themeSetting(cookieValue: unknown): ThemeSetting {
  return parseThemeChoice(cookieValue) ?? "system";
}

/** The Set-Cookie value the browser writes; the /theme route sets the same attributes. */
export function themeCookie(theme: ThemeChoice, secure: boolean): string {
  return [
    `${THEME_COOKIE}=${theme}`,
    "Path=/",
    `Max-Age=${THEME_COOKIE_MAX_AGE}`,
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

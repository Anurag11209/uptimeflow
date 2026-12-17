import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { THEME_COOKIE, themeSetting } from "@/lib/theme";

/**
 * The frame of /sign-in and /sign-up, which the homepage's "Start monitoring",
 * "Sign in" and "Sign up" lead to: the homepage header's Uptime Flow wordmark,
 * in the same place, then one centred column for the form.
 *
 * It renders in the visitor's theme exactly as the homepage does: the
 * `uf-theme` cookie if they pressed Light or Dark there, otherwise "system",
 * which follows their OS with no script (lib/theme.ts). `data-theme-root` is
 * what globals.css and home.css key the light palette on.
 *
 * Deliberately not AuthShell (components/auth/auth-shell.tsx): password reset,
 * two-factor, email verification, invitations and organization setup still
 * use that one, unchanged and dark.
 */
export async function AccountShell({ children }: { children: ReactNode }) {
  const theme = themeSetting((await cookies()).get(THEME_COOKIE)?.value);

  return (
    <div data-theme-root data-theme={theme} className="uf-auth">
      <header className="uf-header uf-auth-header">
        <div className="uf-bar">
          <a className="uf-brand" href="/" aria-label="Uptime Flow home">
            <span className="uf-mark" aria-hidden="true" />
            <span>Uptime Flow</span>
          </a>
        </div>
      </header>
      <main className="uf-auth-main">{children}</main>
    </div>
  );
}

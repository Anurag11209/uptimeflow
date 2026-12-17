import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";
import { THEME_COOKIE, THEME_COOKIE_MAX_AGE, parseThemeChoice } from "@/lib/theme";

/**
 * No-JavaScript path for the homepage's Light/Dark switch.
 *
 * With JS the switch changes the page in place and writes the cookie itself.
 * Before hydration, or with JS off, each button submits its form here instead:
 * store the choice and send the browser back to the homepage, which renders in
 * it.
 *
 * Like the other fallback routes this answers 303 with a fixed, relative
 * Location (lib/no-js-fallback.ts) — nothing from the request picks the
 * destination. The only input is the theme: exactly "light" or "dark" is
 * stored, and anything else leaves the visitor's current setting alone.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const form = await request.formData().catch(() => null);
  const choice = parseThemeChoice(form?.get("theme"));
  const response = seeOther("/");
  if (choice) {
    response.cookies.set(THEME_COOKIE, choice, {
      path: "/",
      maxAge: THEME_COOKIE_MAX_AGE,
      sameSite: "lax",
      secure:
        request.headers.get("x-forwarded-proto") === "https" ||
        new URL(request.url).protocol === "https:",
    });
  }
  return response;
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/");
}

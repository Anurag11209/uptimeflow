import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the profile page's change-password form posts before hydration.
 *
 * Without `method`/`action` the native submit was a GET carrying
 * `currentPassword` and `newPassword` — two live credentials for an account
 * that is already signed in.
 *
 * Reached only with a session cookie: middleware.ts redirects signed-out
 * traffic under /dashboard to /sign-in before this runs.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/profile?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/profile");
}

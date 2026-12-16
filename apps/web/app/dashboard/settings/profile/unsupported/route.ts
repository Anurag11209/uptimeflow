import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the profile page's change-password form posts before hydration.
 *
 * Without `method`/`action` the native submit was a GET carrying
 * `currentPassword` and `newPassword` — two live credentials for an account
 * that is already signed in.
 *
 * Reachable signed out too — this server never sees the session, which lives
 * on the API host (see middleware.ts). That is harmless: nothing here reads the
 * request, and the fixed page it redirects to sends a visitor without a session
 * on to /sign-in.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/profile?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/profile");
}

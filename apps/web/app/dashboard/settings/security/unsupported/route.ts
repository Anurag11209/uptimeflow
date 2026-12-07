import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the security page's two password confirmations post before hydration —
 * the one that begins enabling two-factor auth, and the one that disables it.
 *
 * Both submit the account's current password purely to re-authenticate, so
 * without `method`/`action` the native GET put it in the query string. Enabling
 * and disabling share one fallback because the message is the same either way:
 * the page's scripts did not load, so nothing happened.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/security?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/security");
}

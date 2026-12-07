import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the invite-a-member form posts before its handler is attached.
 *
 * This one genuinely leaked. Measured on a production build:
 *
 *     GET /dashboard/settings/members?email=<REDACTED>&role=viewer
 *
 * The leaked address belongs to a THIRD party who has not yet accepted an
 * invite and never chose to appear in this organization's logs, which is why it
 * is worth fixing even though no credential is involved.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/members?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/members");
}

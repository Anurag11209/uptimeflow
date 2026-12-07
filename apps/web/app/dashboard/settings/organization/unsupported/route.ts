import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the organization settings form posts before its handler is attached.
 *
 * Measured, this form did NOT leak: none of its inputs carry a `name`, so the
 * native submit was `GET /dashboard/settings/organization` with no query at
 * all — it simply discarded every unsaved edit.
 *
 * Fixed anyway because of one field: `billingContact` is a `type="email"` input
 * holding a named person's address. A `name` attribute added to it later would
 * put that address in the query string.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/organization?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/organization");
}

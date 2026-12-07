import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the two-factor challenge posts before its handler is attached.
 *
 * Measured, this form did NOT leak: the code input has an `id` but no `name`,
 * so the native submit was a bare `GET /two-factor?` with an empty query. It
 * did throw away the code the user had typed.
 *
 * Fixed anyway, and this one is the most worth pre-empting: the same field
 * accepts a BACKUP code as well as a TOTP code. A TOTP code is single-use and
 * lives about thirty seconds, but a backup code is long-lived and reusable
 * until spent, so a `name` added here later would leak a durable credential.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/two-factor?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/two-factor");
}

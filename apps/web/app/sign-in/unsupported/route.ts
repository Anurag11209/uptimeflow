import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * The sign-in form's counterpart to `/sign-up/unsupported`.
 *
 * Sign-in leaked exactly as signup did: no `method` or `action` on the form, so
 * a submit before hydration became `GET /sign-in?email=…&password=…`. The
 * password here belongs to an EXISTING account, so the query string holds a
 * live credential rather than one being created.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/sign-in?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/sign-in");
}

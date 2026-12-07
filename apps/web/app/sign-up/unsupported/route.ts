import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the signup form posts when its submit handler is not attached yet —
 * JavaScript off, a chunk that failed, an inline script the CSP blocked, or a
 * click that simply beat hydration.
 *
 * See `seeOther` for why this is a 303 with a relative Location, and why
 * neither handler takes a request.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/sign-up?js=required");
}

/** A stray GET (someone pasting the path) belongs back on the form too. */
export async function GET(): Promise<NextResponse> {
  return seeOther("/sign-up");
}

import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the reset-password form posts when its submit handler is not attached
 * yet — JavaScript off, a chunk that failed, an inline script the CSP blocked,
 * or a click that beat hydration.
 *
 * This form was the worst of the set. With no `method`/`action` the HTML
 * default is GET to the CURRENT url, and this page's url already carries
 * `?token=<reset token>` — so one submit put the new password AND a live reset
 * token in the same query string, address bar, history entry and access log.
 *
 * The redirect deliberately does NOT carry the token onward. It could: the page
 * knows it, and echoing it would let the user retry in place. But that would
 * write the token into another request line, and a reset token is a credential
 * — the retry offered on the page instead is to reopen the link from the email
 * (still valid for the rest of its hour) or request a fresh one. See
 * `seeOther` for why this is a 303 with a relative Location, and why the
 * handlers take no request.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/reset-password?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/reset-password?js=required");
}

import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where a status page's subscribe form posts before its handler is attached.
 *
 * Measured, this form did NOT leak: the email input has an `id` but no `name`,
 * so the native submit serialised nothing. With JavaScript off the input is not
 * even visible. Fixed anyway — a `name` added later would put a member of the
 * public's address in the query string of a page served to everyone.
 *
 * The only fallback route that takes an argument, because it is the only one on
 * a dynamic segment and has to know which status page to return to. It reads
 * `params` and NEVER the request, so there is still no body that could reach a
 * log; the test passes `undefined` as the request to prove it.
 *
 * `/status/<slug>/unsupported` is reachable on a customer's own domain as well
 * as the app's: `isCustomHostCandidate` skips anything under `/status`, so the
 * custom-host rewrite does not swallow the POST.
 */

/**
 * Slugs are lowercase alphanumeric with dashes. Guarding here keeps the
 * redirect target a fixed shape: the Location always begins with the literal
 * `/status/`, so it cannot become protocol-relative or point off-origin however
 * the segment arrives.
 */
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  return seeOther(SLUG.test(slug) ? `/status/${slug}?js=required` : "/");
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  return seeOther(SLUG.test(slug) ? `/status/${slug}` : "/");
}

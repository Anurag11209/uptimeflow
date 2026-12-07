import { NextResponse } from "next/server";

/**
 * The redirect used by the no-JavaScript fallback routes behind our auth forms.
 *
 * Every password form declares `method="post"` and an `action` pointing at one
 * of those routes. Without them the HTML default applies — GET to the current
 * URL — and a submit that beats hydration serialises every field, password
 * included, into the query string, the address bar, browser history and the
 * access log. `GET /sign-up?name=…&email=…&password=…` was observed in a server
 * access log before this existed.
 *
 * Two deliberate properties:
 *
 *  - **303**, so the browser follows with GET. A reload then cannot repost the
 *    credentials, and the POST body never becomes a resubmittable entry.
 *
 *  - **A relative Location.** `NextResponse.redirect` demands an absolute URL,
 *    and the only host available to build one is the one Next derives for
 *    `request.url` — which is not always the host the browser used. Locally it
 *    resolved to `localhost` for a request made to `127.0.0.1`: a cross-origin
 *    Location on a form submission, which our own `form-action 'self'` blocks,
 *    leaving the user on a page that looks dead. Behind Cloudflare that
 *    disagreement is likelier, not less. A relative Location cannot cross an
 *    origin, so it is always permitted and needs no knowledge of the host.
 *
 * Callers pass a hardcoded literal. The destination is deliberately NOT read
 * from the request, which is also why the route handlers take no request
 * argument: there is then neither an open-redirect parameter to validate nor a
 * body that could reach a log.
 */
export function seeOther(path: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location: path } });
}

/**
 * Record ids as they appear in our routes — Prisma uuid/v7 columns.
 *
 * The fallback routes on dynamic segments have to put the id back into the
 * Location so the user returns to the page they were on. Guarding it keeps the
 * target a fixed shape: the Location is a literal path with one validated
 * segment spliced in, so it cannot become protocol-relative, escape upwards, or
 * carry a header separator however the segment arrives.
 */
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecordId(value: string): boolean {
  return RECORD_ID.test(value);
}

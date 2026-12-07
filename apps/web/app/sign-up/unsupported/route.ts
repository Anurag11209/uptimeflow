import { NextResponse } from "next/server";

/**
 * Where the signup form posts when JavaScript has not taken over yet.
 *
 * The form previously declared neither `method` nor `action`, so the HTML
 * default applied: GET, to the current URL. Whenever the submit handler was not
 * attached — JavaScript disabled, a chunk that failed to load, a blocked
 * inline script, or simply a fast click before hydration — the browser
 * serialised the fields into the query string. A real submission was observed
 * as:
 *
 *     GET /sign-up?name=…&email=…&password=…
 *
 * in the server's access log, and the same string lands in the address bar,
 * browser history, and any proxy in front of the app. A password that reaches a
 * URL has to be treated as disclosed.
 *
 * Posting here instead keeps the fields in a request body. This route reads
 * NOTHING from that body: it has no use for the credentials and must not put
 * them anywhere, so it discards them and sends the browser back to the form
 * with an explanation. 303 forces that redirect to be followed with GET, so a
 * reload cannot repost.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/sign-up?js=required");
}

/** A stray GET (someone pasting the path) belongs back on the form too. */
export async function GET(): Promise<NextResponse> {
  return seeOther("/sign-up");
}

/**
 * 303 with a RELATIVE Location, deliberately.
 *
 * `NextResponse.redirect` demands an absolute URL, and the only host available
 * to build one is the one Next derives for `request.url` — which is not always
 * the host the browser used. Locally it resolved to `localhost` for a request
 * made to `127.0.0.1`; in production the app sits behind Cloudflare, so the
 * same disagreement is likelier, not less likely. A cross-origin Location on a
 * form submission is then blocked by our own `form-action 'self'`, and the
 * browser silently stays on the page it was on — which is precisely the
 * failure this route exists to prevent.
 *
 * A relative Location cannot cross an origin, so it is always permitted and
 * needs no knowledge of the external host. 303 forces the browser to follow
 * with GET, so credentials are not reposted on reload.
 */
function seeOther(path: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location: path } });
}

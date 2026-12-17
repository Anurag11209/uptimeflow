import { NextResponse } from "next/server";
import { fetchStatusIncidents, fetchStatusPage } from "@/lib/status-api";
import { liveVersion } from "@/lib/status-live";

/**
 * GET /status/<slug>/live — what an open public status page polls to learn
 * that it is out of date: `{ version }`, a fingerprint of the data the page
 * renders (lib/status-live.ts). When it differs from the version the page was
 * rendered with, the page refreshes itself (live-refresh.tsx).
 *
 * Same-origin on purpose: a status page on a customer's own domain can always
 * reach it (the API's CORS list does not include customer domains), and the
 * custom-host rewrite leaves paths under /status alone.
 *
 * Cheap on purpose: both reads go through the web server's strict 1 s cache
 * (lib/status-api.ts), so polls from any number of open pages cost the API at
 * most one read per page per second per web server. The answer is public — it
 * is derived from the public page — and never cached by browsers or proxies:
 * a cached answer would freeze the page it is meant to refresh.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Same shape check as the no-JS fallback routes; anything else is a 404. */
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  if (!SLUG.test(slug)) return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  try {
    const [page, incidents] = await Promise.all([fetchStatusPage(slug), fetchStatusIncidents(slug)]);
    if (!page) return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
    return NextResponse.json({ version: liveVersion(page, incidents) }, { headers: NO_STORE });
  } catch {
    // The API is unreachable or failing. The open page keeps what it shows and
    // backs off; Retry-After spaces out a crowd of pages retrying together.
    return NextResponse.json(
      { error: "unavailable" },
      { status: 503, headers: { ...NO_STORE, "Retry-After": "15" } },
    );
  }
}

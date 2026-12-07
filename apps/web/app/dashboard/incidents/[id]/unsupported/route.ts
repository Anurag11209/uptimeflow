import type { NextResponse } from "next/server";
import { isRecordId, seeOther } from "@/lib/no-js-fallback";

/**
 * Where the incident comment form posts before its handler is attached.
 *
 * An incident comment is written by a responder during an outage and can
 * quote anything — a customer name, an internal hostname, a stack trace. A
 * native GET put the whole comment in the query string of a page URL.
 *
 * On a dynamic segment, so it takes arguments: it has to know which record to
 * return to. It reads `params` and never the request, and the id is validated
 * before it reaches the Location — an unrecognisable one falls back to the list
 * rather than being echoed into a header.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  return seeOther(isRecordId(id) ? `/dashboard/incidents/${id}?js=required` : "/dashboard/incidents?js=required");
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  return seeOther(isRecordId(id) ? `/dashboard/incidents/${id}` : "/dashboard/incidents");
}

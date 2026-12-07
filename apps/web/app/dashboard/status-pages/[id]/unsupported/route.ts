import type { NextResponse } from "next/server";
import { isRecordId, seeOther } from "@/lib/no-js-fallback";

/**
 * Where the status-page settings form posts before its handler is attached.
 * The form lives in components/status-pages/settings-tab.tsx, rendered on this
 * page.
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
  return seeOther(isRecordId(id) ? `/dashboard/status-pages/${id}?js=required` : "/dashboard/status-pages?js=required");
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  return seeOther(isRecordId(id) ? `/dashboard/status-pages/${id}` : "/dashboard/status-pages");
}

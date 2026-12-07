import type { NextResponse } from "next/server";
import { isRecordId, seeOther } from "@/lib/no-js-fallback";

/**
 * Where the edit-monitor form posts before its handler is attached.
 *
 * Returns to the same edit page, unlike the create fallback: the monitor still
 * exists, so there is somewhere specific to go back to.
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
  return seeOther(isRecordId(id) ? `/dashboard/monitors/${id}/edit?js=required` : "/dashboard/monitors?js=required");
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  return seeOther(isRecordId(id) ? `/dashboard/monitors/${id}/edit` : "/dashboard/monitors");
}

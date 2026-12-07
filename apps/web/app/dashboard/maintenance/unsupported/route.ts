import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the schedule-maintenance form posts before its handler is attached.
 *
 * Title, description and a start/end window. Nothing sensitive, but a native
 * GET silently discarded a window someone had just filled in, and a
 * half-scheduled maintenance window is the kind of thing people only notice
 * when an alert fires during it.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/maintenance?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/maintenance");
}

import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the new-monitor form posts before its handler is attached.
 *
 * Returns to the monitor list rather than back to an empty form: the form state
 * is gone either way, and the list is where the user can see that nothing was
 * created.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/monitors?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/monitors");
}

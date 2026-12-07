import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the new-status-page form posts before its handler is attached.
 *
 * Returns to the list, for the same reason as the new-monitor fallback.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/status-pages?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/status-pages");
}

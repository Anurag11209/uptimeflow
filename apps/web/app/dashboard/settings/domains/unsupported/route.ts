import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the add-custom-domain form posts before its handler is attached.
 *
 * A hostname and the status page to attach it to — public information by
 * definition. Fixed for consistency: every form in the app now posts to a
 * fallback rather than falling back to a GET, which is a rule that can be
 * checked, unlike "every form that happens to carry something sensitive".
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/domains?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/domains");
}

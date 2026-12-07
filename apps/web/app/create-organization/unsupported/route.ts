import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the create-organization form posts before its handler is attached.
 *
 * No credential and no personal data: the fields are an organization name and
 * slug. What the native GET did was navigate to
 * `/create-organization?org-name=…` — losing the input and leaving a brand-new
 * user on a form that looked like it had failed for no reason.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/create-organization?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/create-organization");
}

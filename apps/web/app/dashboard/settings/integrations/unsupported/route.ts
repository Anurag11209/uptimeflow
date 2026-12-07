import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where both integration forms post before their handlers are attached — the
 * Slack/Discord connect form and the outgoing-webhook form.
 *
 * One fallback for both, because the message is the same either way: the
 * page's scripts did not load, so nothing was created. The webhook form's
 * endpoint url is not secret, but the SIGNING SECRET the API generates for it
 * is, and a half-created integration is the state in which someone retries and
 * ends up with two.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/integrations?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/dashboard/settings/integrations");
}

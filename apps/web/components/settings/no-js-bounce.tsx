"use client";

import { useSearchParams } from "next/navigation";
import { NoJsFallbackNotice } from "@/components/settings/no-js-notice";

/**
 * NoJsFallbackNotice with the query-string read built in.
 *
 * The notice itself takes `bounced` as a prop because the pages that shipped
 * with it already had a `useSearchParams()` call to hand. Nine more pages do
 * not, and copying the same three lines into each is how one of them ends up
 * reading the wrong parameter. The pages that already pass `bounced`
 * explicitly keep doing so — this is additive.
 *
 * `export const dynamic = "force-dynamic"` in the root layout is what makes
 * useSearchParams safe to call in a page that would otherwise be static.
 */
export function NoJsBounce({ what }: { what: string }) {
  const bounced = useSearchParams().get("js") === "required";
  return <NoJsFallbackNotice bounced={bounced} what={what} />;
}

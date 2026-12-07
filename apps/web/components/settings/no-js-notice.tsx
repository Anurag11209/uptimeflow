import { Alert } from "@/components/ui/alert";

/**
 * The no-JavaScript story for a settings page that submits credentials.
 *
 * Both halves matter, and they cover different moments:
 *
 *  - `bounced` is set when a submission actually landed on the page's
 *    `/unsupported` fallback route, meaning a form was submitted before its
 *    handler was attached. The user needs to know nothing happened, because the
 *    page they are looking at now is otherwise indistinguishable from the one
 *    they just submitted.
 *  - The `<noscript>` block states the requirement up front, so someone with
 *    JavaScript off is told before typing a password rather than after.
 *
 * Shared between the profile and security pages, which need identical copy. The
 * sign-in, sign-up and reset-password pages keep their own wording: theirs is
 * specific to the one action that page performs.
 */
export function NoJsFallbackNotice({ bounced, what }: { bounced: boolean; what: string }) {
  return (
    <>
      {bounced ? (
        <Alert tone="error">
          Nothing was submitted and nothing has changed — this page&apos;s
          scripts did not load. Reload the page and try again.
        </Alert>
      ) : null}

      <noscript>
        <Alert tone="error">
          {what} needs JavaScript, which is turned off in this browser. Turn it
          on and reload this page — submitting a form as it stands will not
          change anything.
        </Alert>
      </noscript>
    </>
  );
}

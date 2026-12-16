"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { authClient } from "@/lib/auth-client";
import {
  SIGN_IN_NOTICES,
  markDashboardHandoff,
  noticeOnArrival,
  parseSignInReason,
  reasonForMissingSession,
  takeDashboardHandoff,
  type SignInNotice,
} from "@/lib/session-handoff";

const UNREACHABLE = "We could not reach the server. Check your connection, then try again.";

export default function SignInPage() {
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // Why this page is being shown again, if it is: set by the dashboard when it
  // could not use a session, or by this page when its own check after signing
  // in failed. See lib/session-handoff.ts.
  const [notice, setNotice] = useState<SignInNotice | null>(null);
  const arrivalReason = parseSignInReason(searchParams.get("reason"));
  // Read once per mount, in an effect: the marker lives in sessionStorage,
  // which the server render cannot see. Kept in a ref so React's development
  // double-run of effects cannot read it twice and lose it on the second read.
  const cameBack = useRef<boolean | null>(null);
  useEffect(() => {
    if (cameBack.current === null) cameBack.current = takeDashboardHandoff();
    setNotice(noticeOnArrival(arrivalReason, cameBack.current));
  }, [arrivalReason]);

  // Shown after a sign-in rejected for an unverified address. Kept separate
  // from `error` because this state is not a dead end any more — it carries its
  // own copy and the control that resolves it.
  const [unverified, setUnverified] = useState(false);
  const [resend, setResend] = useState<"idle" | "sending" | "sent">("idle");
  const [resendError, setResendError] = useState<string | null>(null);

  // Set when a submission landed on /sign-in/unsupported, i.e. the form was
  // submitted before this handler existed. Read during the server render too,
  // so the explanation is in the HTML for a reader with no JavaScript at all.
  const bouncedWithoutJs = searchParams.get("js") === "required";

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setUnverified(false);
    setResendError(null);
    setPending(true);

    // The auth client throws, rather than returning an error, when a request
    // never completes (API unreachable, connection dropped). Uncaught, that
    // left the button spinning for good.
    let signInResult: Awaited<ReturnType<typeof authClient.signIn.email>>;
    try {
      signInResult = await authClient.signIn.email({ email, password });
    } catch {
      setPending(false);
      setError(UNREACHABLE);
      return;
    }
    const { data: signedIn, error: signInError } = signInResult;

    if (signInError) {
      setPending(false);
      if (signInError.status === 403) {
        // Reached only with the CORRECT password — Better Auth checks
        // credentials before the verification gate — so offering to resend here
        // neither confirms an address to a stranger nor lets one be used to
        // send mail to someone else.
        setUnverified(true);
        return;
      }
      setError(signInError.message ?? "Invalid email or password.");
      return;
    }

    // Accounts with TOTP enabled: the twoFactorClient plugin has already begun
    // navigating to /two-factor, and there is no session until the code is
    // entered. Leave the button busy until that page loads.
    if (signedIn && "twoFactorRedirect" in signedIn && signedIn.twoFactorRedirect) return;

    // Ask the API for the session exactly as the dashboard will: a credentialed
    // request from this page to the API host, which owns the cookie. If that
    // fails here, opening the dashboard would only bounce back, so say why now.
    try {
      const { data: session, error: sessionError } = await authClient.getSession();
      if (!session) {
        setPending(false);
        setNotice(
          reasonForMissingSession(sessionError) === "session-unavailable"
            ? "session-unavailable"
            : "session-not-kept",
        );
        return;
      }
    } catch {
      setPending(false);
      setNotice("session-unavailable");
      return;
    }

    // A full page load rather than router.push: if anything sends the browser
    // back to /sign-in, it arrives as a fresh page that finds this marker and
    // explains, instead of this component staying mounted with its button
    // still spinning — which is what a client-side redirect back to the same
    // route did.
    markDashboardHandoff();
    window.location.assign("/dashboard");
  }

  async function onResendVerification() {
    setResendError(null);
    setResend("sending");

    const { error: sendError } = await authClient.sendVerificationEmail({
      email,
      // Absolute, and the same destination the signup form uses. A RELATIVE
      // callbackURL resolves against the API origin, not the web app: the
      // account still verifies, but the user is then dropped on a raw JSON 404
      // from the API (`Route GET / does not exist`). Measured — this argument
      // is the difference between a working link and a broken landing.
      callbackURL: `${window.location.origin}/verify-email`,
    });

    if (sendError) {
      setResend("idle");
      setResendError(
        sendError.status === 429
          ? "Too many attempts. Wait a minute, then try again."
          : (sendError.message ?? "We could not send the link just now. Try again in a moment."),
      );
      return;
    }

    setResend("sent");
  }

  async function onSocial(provider: "github" | "google") {
    setError(null);
    await authClient.signIn.social({
      provider,
      callbackURL: `${window.location.origin}/dashboard`,
    });
  }

  return (
    <AuthShell
      title="Sign in"
      subtitle="Back to the control room."
      footer={
        <>
          No account yet?{" "}
          <Link href="/sign-up" className="text-brand hover:underline">
            Create one
          </Link>
        </>
      }
    >
      {/*
        method and action are what stop a pre-hydration submit from putting the
        password in a URL. With neither, the HTML default is GET to the current
        page, which serialises every field — including the password of an
        existing account — into the query string, the address bar, history and
        the access log. onSubmit calls preventDefault, so once hydrated these
        attributes are never used; they exist for the window before that, and
        for JavaScript being off.
      */}
      <form
        onSubmit={onSubmit}
        method="post"
        action="/sign-in/unsupported"
        className="space-y-5"
        noValidate
      >
        {error ? <Alert tone="error">{error}</Alert> : null}

        {notice ? (
          <Alert tone={SIGN_IN_NOTICES[notice].tone} data-testid="sign-in-notice">
            {SIGN_IN_NOTICES[notice].text}
          </Alert>
        ) : null}

        {bouncedWithoutJs ? (
          <Alert tone="error">
            We could not sign you in because this page&apos;s scripts did not
            load. Your password was not submitted. Enable JavaScript, or reload
            the page and try again.
          </Alert>
        ) : null}

        {unverified ? (
          <Alert tone="warning">
            <p className="font-medium">Your email address is not verified yet.</p>

            {resend === "sent" ? (
              <p className="mt-1">
                We sent a new verification link to {email}. It is valid for one
                hour — open it in this browser, and you will be signed in.
              </p>
            ) : (
              <>
                <p className="mt-1">
                  Open the link from your verification email in this browser to
                  finish. If it has expired or never arrived, send yourself a
                  fresh one.
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="mt-3"
                  loading={resend === "sending"}
                  onClick={onResendVerification}
                >
                  Email me a new link
                </Button>
              </>
            )}

            {resendError ? <p className="mt-2 font-medium">{resendError}</p> : null}
          </Alert>
        ) : null}

        <noscript>
          <Alert tone="error">
            Signing in needs JavaScript, which is turned off in this browser.
            Turn it on and reload this page — submitting the form as it stands
            will not sign you in.
          </Alert>
        </noscript>

        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              // The link would go to whatever is in this field, so a changed
              // address invalidates both the warning and any "sent" state.
              setUnverified(false);
              setResend("idle");
              setResendError(null);
            }}
            placeholder="you@company.com"
          />
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link
              href="/forgot-password"
              className="text-xs text-muted hover:text-brand"
            >
              Forgot password?
            </Link>
          </div>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••••••"
          />
        </div>

        <Button type="submit" className="w-full" loading={pending}>
          Sign in
        </Button>
      </form>

      <div className="my-6 flex items-center gap-3 text-[11px] uppercase tracking-widest text-muted/60">
        <span className="h-px flex-1 bg-line-soft" />
        or continue with
        <span className="h-px flex-1 bg-line-soft" />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Button type="button" variant="secondary" onClick={() => onSocial("github")}>
          GitHub
        </Button>
        <Button type="button" variant="secondary" onClick={() => onSocial("google")}>
          Google
        </Button>
      </div>
    </AuthShell>
  );
}

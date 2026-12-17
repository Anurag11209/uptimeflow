"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AccountCard,
  AccountDivider,
  AccountNotice,
  PasswordField,
  ProviderMark,
  Spinner,
  SubmitButton,
  TextField,
} from "@/components/auth/account-form";
import { authClient } from "@/lib/auth-client";
import {
  PROVIDER_NAMES,
  UNREACHABLE,
  signInProblem,
  socialSignInProblem,
  type SignInField,
  type SignInProblem,
  type SocialProvider,
} from "@/lib/auth-messages";
import {
  SIGN_IN_NOTICES,
  markDashboardHandoff,
  noticeOnArrival,
  parseSignInReason,
  reasonForMissingSession,
  takeDashboardHandoff,
  type SignInNotice,
} from "@/lib/session-handoff";

/** The other ways in, in the order they are offered. */
const PROVIDERS: SocialProvider[] = ["github", "google"];

/** The form's error; the fields it is about point to it. */
const FORM_ERROR = "sign-in-error";

export default function SignInPage() {
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  // Whatever went into the fields before this script ran — a password manager,
  // or someone typing while the page loads — is on screen but not in state, and
  // the next render would wipe it. Take it in.
  useEffect(() => {
    const filledEmail = emailInput.current?.value;
    const filledPassword = passwordInput.current?.value;
    if (filledEmail) setEmail(filledEmail);
    if (filledPassword) setPassword(filledPassword);
  }, []);

  // A refusal from the server, or no answer at all: shown above the fields,
  // with the fields it is about marked invalid.
  const [error, setError] = useState<SignInProblem | null>(null);
  // A field left empty, named under the field before anything is sent.
  const [missing, setMissing] = useState<Partial<Record<SignInField, string>>>({});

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

  // GitHub or Google: the one being started, and why it could not be.
  const [social, setSocial] = useState<SocialProvider | null>(null);
  const [socialError, setSocialError] = useState<string | null>(null);

  // Set when a submission landed on /sign-in/unsupported, i.e. the form was
  // submitted before this handler existed. Read during the server render too,
  // so the explanation is in the HTML for a reader with no JavaScript at all.
  const bouncedWithoutJs = searchParams.get("js") === "required";

  // Leaving for the dashboard or a provider keeps the buttons busy until the
  // page goes. If Back restores it from the back/forward cache, it is no
  // longer busy.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setPending(false);
      setSocial(null);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  function showError(problem: SignInProblem) {
    setError(problem);
    // Straight to the field to fix: the address when that is all it is about,
    // otherwise the password, which is the likelier mistake.
    const onlyEmail = problem.fields.length === 1 && problem.fields[0] === "email";
    (onlyEmail ? emailInput : passwordInput).current?.focus();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    // Send what the fields show. Browser autofill can change them without an
    // event React sees, so state may be behind; bring it up to date too.
    const enteredEmail = emailInput.current?.value ?? email;
    const enteredPassword = passwordInput.current?.value ?? password;
    setEmail(enteredEmail);
    setPassword(enteredPassword);
    setError(null);
    setNotice(null);
    setUnverified(false);
    setResendError(null);
    setSocialError(null);

    // Nothing to send without both. Say which is missing rather than spend a
    // request on the server's less specific answer.
    const empty: Partial<Record<SignInField, string>> = {};
    if (!enteredEmail) empty.email = "Enter your email address.";
    if (!enteredPassword) empty.password = "Enter your password.";
    setMissing(empty);
    if (empty.email || empty.password) {
      (empty.email ? emailInput : passwordInput).current?.focus();
      return;
    }

    setPending(true);

    // The auth client throws, rather than returning an error, when a request
    // never completes (API unreachable, connection dropped). Uncaught, that
    // left the button spinning for good.
    let signInResult: Awaited<ReturnType<typeof authClient.signIn.email>>;
    try {
      signInResult = await authClient.signIn.email({
        email: enteredEmail,
        password: enteredPassword,
      });
    } catch {
      setPending(false);
      showError({ message: UNREACHABLE, fields: [] });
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
      showError(signInProblem(signInError));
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

    let sendError: { status?: number; message?: string } | null;
    try {
      ({ error: sendError } = await authClient.sendVerificationEmail({
        email,
        // Absolute, and the same destination the signup form uses. A RELATIVE
        // callbackURL resolves against the API origin, not the web app: the
        // account still verifies, but the user is then dropped on a raw JSON 404
        // from the API (`Route GET / does not exist`). Measured — this argument
        // is the difference between a working link and a broken landing.
        callbackURL: `${window.location.origin}/verify-email`,
      }));
    } catch {
      // Never answered: nothing was sent, so the offer stays.
      setResend("idle");
      setResendError(UNREACHABLE);
      return;
    }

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

  async function onSocial(provider: SocialProvider) {
    setError(null);
    setSocialError(null);
    setSocial(provider);
    try {
      const { error: socialFailure } = await authClient.signIn.social({
        provider,
        callbackURL: `${window.location.origin}/dashboard`,
      });
      // On success the auth client is already sending the browser to the
      // provider: stay busy until the page goes.
      if (!socialFailure) return;
      // Previously dropped, so a provider the API has no credentials for left
      // the button doing nothing at all.
      setSocialError(socialSignInProblem(provider, socialFailure));
    } catch {
      setSocialError(UNREACHABLE);
    }
    setSocial(null);
  }

  const about = (field: SignInField) => Boolean(error?.fields.includes(field));

  return (
    <AccountCard title="Sign in" lede="Welcome back to Uptime Flow.">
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
        className="uf-auth-form"
        noValidate
      >
        {error ? (
          <AccountNotice tone="error" id={FORM_ERROR}>
            <p>{error.message}</p>
          </AccountNotice>
        ) : null}

        {notice ? (
          <AccountNotice tone={SIGN_IN_NOTICES[notice].tone} data-testid="sign-in-notice">
            <p>{SIGN_IN_NOTICES[notice].text}</p>
          </AccountNotice>
        ) : null}

        {bouncedWithoutJs ? (
          <AccountNotice tone="error">
            <p>
              We could not sign you in because this page&apos;s scripts did not
              load. Your password was not submitted. Enable JavaScript, or reload
              the page and try again.
            </p>
          </AccountNotice>
        ) : null}

        {unverified ? (
          <AccountNotice tone="warning" heading="Your email address is not verified yet.">
            {resend === "sent" ? (
              <p>
                We sent a new verification link to <strong>{email}</strong>. It is
                valid for one hour — open it in this browser, and you will be
                signed in.
              </p>
            ) : (
              <>
                <p>
                  Open the link from your verification email in this browser to
                  finish. If it has expired or never arrived, send yourself a
                  fresh one.
                </p>
                <button
                  type="button"
                  className="uf-auth-button uf-auth-secondary uf-auth-button-compact"
                  disabled={resend === "sending"}
                  data-pending={resend === "sending" || undefined}
                  onClick={onResendVerification}
                >
                  {resend === "sending" ? <Spinner /> : null}
                  Email me a new link
                </button>
              </>
            )}

            {resendError ? <p className="uf-auth-notice-problem">{resendError}</p> : null}
          </AccountNotice>
        ) : null}

        <noscript>
          <AccountNotice tone="error">
            <p>
              Signing in needs JavaScript, which is turned off in this browser.
              Turn it on and reload this page — submitting the form as it stands
              will not sign you in.
            </p>
          </AccountNotice>
        </noscript>

        <TextField
          ref={emailInput}
          id="email"
          name="email"
          type="email"
          label="Email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          error={missing.email}
          invalid={about("email")}
          describedBy={about("email") ? FORM_ERROR : undefined}
          onChange={(e) => {
            setEmail(e.target.value);
            setMissing((fields) => ({ ...fields, email: undefined }));
            // The link would go to whatever is in this field, so a changed
            // address invalidates both the warning and any "sent" state.
            setUnverified(false);
            setResend("idle");
            setResendError(null);
          }}
          placeholder="you@company.com"
        />

        <PasswordField
          ref={passwordInput}
          id="password"
          name="password"
          label="Password"
          autoComplete="current-password"
          required
          value={password}
          error={missing.password}
          invalid={about("password")}
          describedBy={about("password") ? FORM_ERROR : undefined}
          onChange={(e) => {
            setPassword(e.target.value);
            setMissing((fields) => ({ ...fields, password: undefined }));
          }}
          after={
            <p className="uf-auth-field-after">
              <Link href="/forgot-password" className="uf-auth-link">
                Forgot password?
              </Link>
            </p>
          }
        />

        <SubmitButton pending={pending} pendingLabel="Signing in…" disabled={social !== null}>
          Sign in
        </SubmitButton>

        {/* The button's own label changes too, but focus is often still in the password field. */}
        <p className="sr-only" role="status">
          {pending ? "Signing in…" : social ? `Redirecting to ${PROVIDER_NAMES[social]}…` : ""}
        </p>
      </form>

      <AccountDivider />

      <div className="uf-auth-social">
        {PROVIDERS.map((provider) => (
          <button
            key={provider}
            type="button"
            className="uf-auth-button uf-auth-secondary"
            disabled={pending || social !== null}
            data-pending={social === provider || undefined}
            onClick={() => onSocial(provider)}
          >
            {social === provider ? <Spinner /> : <ProviderMark provider={provider} />}
            {social === provider
              ? `Redirecting to ${PROVIDER_NAMES[provider]}…`
              : `Continue with ${PROVIDER_NAMES[provider]}`}
          </button>
        ))}
      </div>

      {socialError ? (
        <AccountNotice tone="error">
          <p>{socialError}</p>
        </AccountNotice>
      ) : null}

      <p className="uf-auth-switch">
        New to Uptime Flow?{" "}
        <Link href="/sign-up" className="uf-auth-link">
          Create an account
        </Link>
      </p>
    </AccountCard>
  );
}

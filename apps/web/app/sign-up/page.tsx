"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Mail } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import {
  AccountCard,
  AccountNotice,
  PasswordField,
  SubmitButton,
  TextField,
} from "@/components/auth/account-form";
import { authClient } from "@/lib/auth-client";
import {
  SIGN_UP_FIELDS,
  SIGN_UP_MISSING,
  UNREACHABLE,
  signUpFieldErrors,
  signUpProblem,
  type SignUpField,
  type SignUpFieldErrors,
  type SignUpProblem,
} from "@/lib/auth-messages";

export default function SignUpPage() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // A refusal from the server, or no answer at all: shown under the field it is
  // about, otherwise above the form.
  const [error, setError] = useState<SignUpProblem | null>(null);
  // The form's own checks, each under its field: found before anything is sent.
  const [problems, setProblems] = useState<SignUpFieldErrors>({});
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const changingEmail = useRef(false);

  // Whatever went into the fields before this script ran — a password manager,
  // or someone typing while the page loads — is on screen but not in state, and
  // the next render would wipe it. Take it in.
  useEffect(() => {
    const filled = {
      name: nameInput.current?.value,
      email: emailInput.current?.value,
      password: passwordInput.current?.value,
    };
    if (filled.name) setName(filled.name);
    if (filled.email) setEmail(filled.email);
    if (filled.password) setPassword(filled.password);
  }, []);

  // Set when a submission reached /sign-up/unsupported, i.e. the form was
  // submitted before this handler existed. Read during the server render too,
  // so the explanation is in the HTML for a reader with no JavaScript at all.
  const bouncedWithoutJs = useSearchParams().get("js") === "required";

  // The confirmation replaces the form, so start there: a screen reader reads
  // its heading, and Tab continues from it. Going back to change the address
  // lands in the address field with it selected.
  useEffect(() => {
    if (done) {
      confirmation.current?.focus();
    } else if (changingEmail.current) {
      changingEmail.current = false;
      emailInput.current?.focus();
      emailInput.current?.select();
    }
  }, [done]);

  const inputs = { name: nameInput, email: emailInput, password: passwordInput };

  function fail(problem: SignUpProblem) {
    setError(problem);
    if (problem.field) inputs[problem.field].current?.focus();
  }

  const fieldError = (field: SignUpField) =>
    problems[field] ?? (error?.field === field ? error.message : null);

  /** Editing a field clears what was said about it. */
  function edited(field: SignUpField) {
    setProblems((found) => (found[field] ? { ...found, [field]: undefined } : found));
    if (error?.field === field) setError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    // Send what the fields show. Browser autofill can change them without an
    // event React sees, so state may be behind; bring it up to date too.
    const entered = {
      name: nameInput.current?.value ?? name,
      email: emailInput.current?.value ?? email,
      password: passwordInput.current?.value ?? password,
    };
    setName(entered.name);
    setEmail(entered.email);
    setPassword(entered.password);

    // Every field is checked, so one submit names all there is to fix, each
    // under its own field. Nothing is sent until they pass.
    const found = signUpFieldErrors(entered);
    const first = SIGN_UP_FIELDS.find((field) => found[field]);
    if (first) {
      // Rendered before focus moves, so the field already carries its message
      // when a screen reader announces it.
      flushSync(() => setProblems(found));
      inputs[first].current?.focus();
      return;
    }
    setProblems({});

    setPending(true);
    let signUpResult: Awaited<ReturnType<typeof authClient.signUp.email>>;
    try {
      signUpResult = await authClient.signUp.email({
        name: entered.name,
        email: entered.email,
        password: entered.password,
        // After the user clicks the emailed link, Better Auth verifies the
        // token, auto-signs them in, and redirects here.
        callbackURL: `${window.location.origin}/verify-email`,
      });
    } catch {
      // Thrown rather than returned when the request never completes. Uncaught,
      // that left the button spinning for good.
      setPending(false);
      fail({ message: UNREACHABLE, field: null });
      return;
    }
    setPending(false);

    if (signUpResult.error) {
      fail(signUpProblem(signUpResult.error));
      return;
    }

    setDone(true);
  }

  if (done) {
    return (
      <AccountCard
        headingRef={confirmation}
        icon={<Mail />}
        title="Check your inbox"
        lede={
          <>
            We sent a verification link to <strong>{email}</strong>.
          </>
        }
      >
        <h2 className="uf-auth-steps-heading">What to do next</h2>
        <ol role="list" className="uf-auth-steps">
          <li>
            <span>
              Open the email with the subject <strong>Verify your email address</strong>.
            </span>
          </li>
          <li>
            <span>
              Select <strong>Verify email</strong> in this browser. The link expires in one
              hour.
            </span>
          </li>
          <li>
            <span>You&apos;re signed in, and your account is ready.</span>
          </li>
        </ol>

        <div className="uf-auth-notes">
          <p>
            Reading your email on another device? Sign in there with your new password first,
            then open the link.
          </p>
          <p>
            No email after a few minutes? Check your spam folder, or{" "}
            <Link href="/sign-in" className="uf-auth-link">
              sign in
            </Link>{" "}
            to send a new link.
          </p>
        </div>

        <p className="uf-auth-switch">
          Wrong address?{" "}
          <button
            type="button"
            className="uf-auth-link"
            onClick={() => {
              changingEmail.current = true;
              setDone(false);
            }}
          >
            Use a different email
          </button>
        </p>
      </AccountCard>
    );
  }

  // The length rule stays in view under the password, unless the message there
  // already states it.
  const passwordError = fieldError("password");
  const passwordHint =
    !passwordError || passwordError === SIGN_UP_MISSING.password
      ? "At least 12 characters."
      : undefined;

  return (
    <AccountCard
      title="Create your account"
      lede="Start monitoring with Uptime Flow. We'll email you a link to confirm your address."
    >
      {/*
        method and action are what stop a pre-hydration submit from putting the
        password in a URL. With neither, the HTML default is GET to the current
        page, which serialises every field — including the password — into the
        query string, the address bar, history, and the access log. onSubmit
        calls preventDefault, so once hydrated these attributes are never used;
        they exist for the window before that, and for JavaScript being off.
      */}
      <form
        onSubmit={onSubmit}
        method="post"
        action="/sign-up/unsupported"
        className="uf-auth-form"
        noValidate
      >
        {error && !error.field ? (
          <AccountNotice tone="error">
            <p>{error.message}</p>
          </AccountNotice>
        ) : null}

        {bouncedWithoutJs ? (
          <AccountNotice tone="error">
            <p>
              We could not create your account because this page&apos;s scripts
              did not load. Your details were not submitted. Enable JavaScript, or
              reload the page and try again.
            </p>
          </AccountNotice>
        ) : null}

        <noscript>
          <AccountNotice tone="error">
            <p>
              Creating an account needs JavaScript, which is turned off in this
              browser. Turn it on and reload this page — submitting the form as it
              stands will not create an account.
            </p>
          </AccountNotice>
        </noscript>

        <TextField
          ref={nameInput}
          id="name"
          name="name"
          label="Full name"
          autoComplete="name"
          required
          value={name}
          error={fieldError("name")}
          onChange={(e) => {
            setName(e.target.value);
            edited("name");
          }}
          placeholder="Ada Lovelace"
        />

        <TextField
          ref={emailInput}
          id="email"
          name="email"
          type="email"
          label="Work email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          hint="We'll send a verification link to this address."
          error={fieldError("email")}
          onChange={(e) => {
            setEmail(e.target.value);
            edited("email");
          }}
          placeholder="you@company.com"
        />

        <PasswordField
          ref={passwordInput}
          id="password"
          name="password"
          label="Password"
          autoComplete="new-password"
          required
          minLength={12}
          value={password}
          hint={passwordHint}
          error={passwordError}
          onChange={(e) => {
            setPassword(e.target.value);
            edited("password");
          }}
        />

        <SubmitButton pending={pending} pendingLabel="Creating account…">
          Create account
        </SubmitButton>

        <p className="sr-only" role="status">
          {pending ? "Creating account…" : ""}
        </p>
      </form>

      <p className="uf-auth-switch">
        Already have an account?{" "}
        <Link href="/sign-in" className="uf-auth-link">
          Sign in
        </Link>
      </p>
    </AccountCard>
  );
}

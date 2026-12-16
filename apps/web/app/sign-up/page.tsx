"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { authClient } from "@/lib/auth-client";

export default function SignUpPage() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  // Set when a submission reached /sign-up/unsupported, i.e. the form was
  // submitted before this handler existed. Read during the server render too,
  // so the explanation is in the HTML for a reader with no JavaScript at all.
  const bouncedWithoutJs = useSearchParams().get("js") === "required";

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (password.length < 12) {
      setError("Password must be at least 12 characters.");
      return;
    }

    setPending(true);
    const { error: signUpError } = await authClient.signUp.email({
      name,
      email,
      password,
      // After the user clicks the emailed link, Better Auth verifies the
      // token, auto-signs them in, and redirects here.
      callbackURL: `${window.location.origin}/verify-email`,
    });
    setPending(false);

    if (signUpError) {
      setError(signUpError.message ?? "Could not create your account.");
      return;
    }

    setDone(true);
  }

  if (done) {
    return (
      <AuthShell
        title="Check your inbox"
        subtitle={`We sent a verification link to ${email}. Open it in this browser to activate your account.`}
        footer={
          <Link href="/sign-in" className="text-brand hover:underline">
            Back to sign in
          </Link>
        }
      >
        <Alert tone="success">
          Account created. Email verification is required before your first
          sign-in. Reading the email on another device? Sign in there first,
          then open the link.
        </Alert>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Create your account"
      subtitle="Twelve characters minimum on the password — this account will guard production."
      footer={
        <>
          Already registered?{" "}
          <Link href="/sign-in" className="text-brand hover:underline">
            Sign in
          </Link>
        </>
      }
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
        className="space-y-5"
        noValidate
      >
        {error ? <Alert tone="error">{error}</Alert> : null}

        {bouncedWithoutJs ? (
          <Alert tone="error">
            We could not create your account because this page&apos;s scripts
            did not load. Your details were not submitted. Enable JavaScript, or
            reload the page and try again.
          </Alert>
        ) : null}

        <noscript>
          <Alert tone="error">
            Creating an account needs JavaScript, which is turned off in this
            browser. Turn it on and reload this page — submitting the form as it
            stands will not create an account.
          </Alert>
        </noscript>

        <div className="space-y-2">
          <Label htmlFor="name">Full name</Label>
          <Input
            id="name"
            name="name"
            autoComplete="name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ada Lovelace"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="email">Work email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="new-password"
            required
            minLength={12}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="At least 12 characters"
          />
        </div>

        <Button type="submit" className="w-full" loading={pending}>
          Create account
        </Button>
      </form>
    </AuthShell>
  );
}

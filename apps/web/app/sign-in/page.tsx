"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { authClient } from "@/lib/auth-client";

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // Set when a submission landed on /sign-in/unsupported, i.e. the form was
  // submitted before this handler existed. Read during the server render too,
  // so the explanation is in the HTML for a reader with no JavaScript at all.
  const bouncedWithoutJs = useSearchParams().get("js") === "required";

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setPending(true);

    const { error: signInError } = await authClient.signIn.email({
      email,
      password,
    });

    if (signInError) {
      setPending(false);
      if (signInError.status === 403) {
        setError(
          "Your email address is not verified yet. Check your inbox for the verification link.",
        );
        return;
      }
      setError(signInError.message ?? "Invalid email or password.");
      return;
    }

    // Accounts with TOTP enabled never reach here — the twoFactorClient
    // plugin redirects to /two-factor instead.
    router.push("/dashboard");
    router.refresh();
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

        {bouncedWithoutJs ? (
          <Alert tone="error">
            We could not sign you in because this page&apos;s scripts did not
            load. Your password was not submitted. Enable JavaScript, or reload
            the page and try again.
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
            onChange={(e) => setEmail(e.target.value)}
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

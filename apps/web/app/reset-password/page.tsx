"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { authClient } from "@/lib/auth-client";

/**
 * The reset email links to the API, which validates the token and redirects
 * here with ?token=...; an invalid link arrives as ?error=INVALID_TOKEN.
 */
function ResetPasswordInner() {
  const router = useRouter();
  const params = useSearchParams();
  const token = params.get("token");
  const linkError = params.get("error");
  // Set when a submission landed on /reset-password/unsupported, i.e. the form
  // was submitted before this handler existed.
  const bouncedWithoutJs = params.get("js") === "required";

  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // Checked BEFORE the token branch below, deliberately: the fallback redirect
  // drops the token rather than writing it into another request line, so by the
  // time we are here there is no `?token=` left. Falling through would tell the
  // user their link was invalid, which is both wrong and alarming — their link
  // is fine, the page's scripts were not.
  if (bouncedWithoutJs) {
    return (
      <AuthShell
        title="Password not changed"
        subtitle="This page's scripts did not load, so your new password was not submitted."
        footer={
          <Link href="/forgot-password" className="text-brand hover:underline">
            Request a new link
          </Link>
        }
      >
        <Alert tone="error">
          Nothing was sent and nothing has changed. Open the link from your
          email again with JavaScript enabled — it stays valid for an hour — or
          request a fresh one.
        </Alert>
      </AuthShell>
    );
  }

  if (linkError || !token) {
    return (
      <AuthShell
        title="Link invalid"
        subtitle="This reset link is invalid or has expired. Request a fresh one — they're valid for an hour."
        footer={
          <Link href="/forgot-password" className="text-brand hover:underline">
            Request a new link
          </Link>
        }
      >
        <Alert tone="error">Password reset token rejected.</Alert>
      </AuthShell>
    );
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (password.length < 12) {
      setError("Password must be at least 12 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }

    setPending(true);
    const { error: resetError } = await authClient.resetPassword({
      newPassword: password,
      token: token!,
    });
    setPending(false);

    if (resetError) {
      setError(resetError.message ?? "Could not reset the password.");
      return;
    }

    router.push("/sign-in");
  }

  return (
    <AuthShell
      title="Choose a new password"
      subtitle="All other sessions for this account will be revoked."
    >
      {/*
        method and action are what stop a pre-hydration submit from putting
        credentials in a URL. With neither, the HTML default is GET to the
        current page — and this page's URL already carries ?token=, so one
        submit would have put the new password and a live reset token in the
        same query string, history entry and access log. onSubmit calls
        preventDefault, so once hydrated these attributes are never used.
      */}
      <form
        onSubmit={onSubmit}
        method="post"
        action="/reset-password/unsupported"
        className="space-y-5"
        noValidate
      >
        {error ? <Alert tone="error">{error}</Alert> : null}

        <noscript>
          <Alert tone="error">
            Choosing a new password needs JavaScript, which is turned off in this
            browser. Turn it on and reload this page — submitting the form as it
            stands will not change your password.
          </Alert>
        </noscript>

        <div className="space-y-2">
          <Label htmlFor="password">New password</Label>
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

        <div className="space-y-2">
          <Label htmlFor="confirm">Confirm password</Label>
          <PasswordInput
            id="confirm"
            name="confirmPassword"
            autoComplete="new-password"
            required
            minLength={12}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="Repeat the new password"
          />
        </div>

        <Button type="submit" className="w-full" loading={pending}>
          Reset password
        </Button>
      </form>
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense>
      <ResetPasswordInner />
    </Suspense>
  );
}

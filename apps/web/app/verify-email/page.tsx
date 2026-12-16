"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { VERIFICATION_UNRECOGNIZED_BROWSER } from "@backend-uptime/shared";
import { AuthShell } from "@/components/auth/auth-shell";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Landing target of the verification email. Better Auth verifies the token
 * server-side, auto-signs the user in, and redirects here; failures arrive
 * as ?error=invalid_token / token_expired.
 *
 * One failure is not about the token: the link was opened in a browser the
 * API cannot tie to the account (another device, a mail app's built-in
 * browser, or somebody who did not create the account at all). Nothing was
 * changed by that request, and signing in here is the way through.
 */
function VerifyEmailInner() {
  const params = useSearchParams();
  const error = params.get("error");

  if (error === VERIFICATION_UNRECOGNIZED_BROWSER) {
    return (
      <AuthShell
        title="Confirm it's you"
        subtitle="A verification link only works in a browser that created the account or has signed in to it."
        footer={
          <Link href="/forgot-password" className="text-brand hover:underline">
            Forgot your password?
          </Link>
        }
      >
        <Alert tone="warning">
          <p className="font-medium">Your email address is not verified yet.</p>
          <p className="mt-1">
            Open the link in the browser you signed up in — or sign in here
            with your password, then open the link again.
          </p>
          <p className="mt-2">
            Did not create this account? Nothing has been activated, and you
            can ignore the email.
          </p>
        </Alert>
        <Link href="/sign-in" className="mt-6 block">
          <Button className="w-full">Sign in</Button>
        </Link>
      </AuthShell>
    );
  }

  if (error) {
    const expired = error.toLowerCase().includes("expired");
    return (
      <AuthShell
        title={expired ? "Link expired" : "Verification failed"}
        subtitle={
          expired
            ? "Verification links are valid for one hour. Sign in to request a fresh one."
            : "That verification link is invalid or was already used."
        }
        footer={
          <Link href="/sign-in" className="text-brand hover:underline">
            Back to sign in
          </Link>
        }
      >
        <Alert tone="error">
          Verification token rejected
          <span className="font-[family-name:var(--font-mono)]"> ({error})</span>.
        </Alert>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Email verified"
      subtitle="Your account is active and you are signed in."
    >
      <Alert tone="success">Welcome aboard — your address is confirmed.</Alert>
      <Link href="/dashboard" className="mt-6 block">
        <Button className="w-full">Continue to dashboard</Button>
      </Link>
    </AuthShell>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense>
      <VerifyEmailInner />
    </Suspense>
  );
}

import type { NextResponse } from "next/server";
import { seeOther } from "@/lib/no-js-fallback";

/**
 * Where the forgot-password form posts before its handler is attached.
 *
 * Measured, this form did NOT leak: its email input carries an `id` but no
 * `name`, and form serialisation reads `name`, so the native submit was a bare
 * `GET /forgot-password?` with an empty query. What it did do was navigate away
 * and silently discard the address the user had typed.
 *
 * Fixed anyway, because the leak is one attribute away — adding `name="email"`
 * for autofill or a server action would turn this into
 * `GET /forgot-password?email=…`, and on an unauthenticated page that is both
 * personal data and an account-enumeration hint in every access log it passes
 * through.
 */
export async function POST(): Promise<NextResponse> {
  return seeOther("/forgot-password?js=required");
}

export async function GET(): Promise<NextResponse> {
  return seeOther("/forgot-password");
}

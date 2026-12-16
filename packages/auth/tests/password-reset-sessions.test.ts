import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/index.js";

/**
 * Regression: resetting a password did not end the sessions the old password
 * had opened. Someone who had signed in with a stolen or guessed password
 * stayed signed in after the owner reset it — while the reset page promised
 * "All other sessions for this account will be revoked."
 *
 * Sessions live in secondary storage here, as they do in production (Redis).
 */

const OLD_PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "an entirely different passphrase";
const EMAIL = "owner@example.com";

function makeAuth(revokeSessionsOnPasswordReset: boolean) {
  const store = new Map<string, string>();
  const resetTokens: string[] = [];

  const auth = betterAuth({
    baseURL: "http://localhost:4000",
    secret: "s".repeat(32),
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] } as never),
    secondaryStorage: {
      get: (key) => store.get(key) ?? null,
      set: (key, value) => {
        store.set(key, value);
      },
      delete: (key) => {
        store.delete(key);
      },
    },
    rateLimit: { enabled: false },
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset,
      sendResetPassword: async ({ token }) => {
        resetTokens.push(token);
      },
    },
  });
  return { auth, resetTokens };
}

type Harness = ReturnType<typeof makeAuth>;

/** Only the session token: the server-side session, not a client-side cache. */
function sessionCookie(headers: Headers): Headers {
  const token = headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .find((pair) => pair.includes("session_token="));
  if (!token) throw new Error("no session cookie was set");
  return new Headers({ cookie: token });
}

async function signIn({ auth }: Harness, password: string): Promise<Headers> {
  const { headers } = await auth.api.signInEmail({
    body: { email: EMAIL, password },
    returnHeaders: true,
  });
  return sessionCookie(headers);
}

async function resetPassword({ auth, resetTokens }: Harness): Promise<void> {
  await auth.api.requestPasswordReset({ body: { email: EMAIL } });
  const token = resetTokens.at(-1);
  if (!token) throw new Error("no reset token was issued");
  await auth.api.resetPassword({ body: { newPassword: NEW_PASSWORD, token } });
}

async function scenario(h: Harness) {
  await h.auth.api.signUpEmail({ body: { name: "Owner", email: EMAIL, password: OLD_PASSWORD } });
  // Two devices signed in with the old password — one of them not the owner's.
  const laptop = await signIn(h, OLD_PASSWORD);
  const intruder = await signIn(h, OLD_PASSWORD);
  expect(await h.auth.api.getSession({ headers: laptop })).not.toBeNull();
  expect(await h.auth.api.getSession({ headers: intruder })).not.toBeNull();
  return { laptop, intruder };
}

describe("password reset ends existing sessions", () => {
  it("signs out every session opened with the old password", async () => {
    const h = makeAuth(true);
    const { laptop, intruder } = await scenario(h);

    await resetPassword(h);

    expect(await h.auth.api.getSession({ headers: intruder })).toBeNull();
    expect(await h.auth.api.getSession({ headers: laptop })).toBeNull();
  });

  it("still lets the owner sign in with the new password, and not the old one", async () => {
    const h = makeAuth(true);
    await scenario(h);
    await resetPassword(h);

    const fresh = await signIn(h, NEW_PASSWORD);
    expect(await h.auth.api.getSession({ headers: fresh })).not.toBeNull();
    await expect(signIn(h, OLD_PASSWORD)).rejects.toMatchObject({ status: "UNAUTHORIZED" });
  });

  it("without the setting the intruder's session survives (the gap this closes)", async () => {
    const h = makeAuth(false);
    const { intruder } = await scenario(h);

    await resetPassword(h);

    expect(await h.auth.api.getSession({ headers: intruder })).not.toBeNull();
  });
});

describe("createAuth", () => {
  it("turns session revocation on for password resets", () => {
    const auth = createAuth({
      prisma: {} as never,
      redis: {} as never,
      emailQueue: {} as never,
      secret: "s".repeat(32),
      baseUrl: "http://localhost:4000",
      webUrl: "http://localhost:3000",
      isProduction: false,
    });
    expect(auth.options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(true);
  });
});

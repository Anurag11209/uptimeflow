import { createHmac, timingSafeEqual } from "node:crypto";
import type { BetterAuthPlugin, GenericEndpointContext, User } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { VERIFICATION_UNRECOGNIZED_BROWSER } from "@backend-uptime/shared";

/**
 * Ties a browser to an account before a verification link is honoured there.
 *
 * A verification link proves one thing: whoever opens it can read the mailbox.
 * Better Auth then marks the address verified and signs that browser in. It
 * never asks who chose the account's password. So anyone could register
 * somebody else's address with a password of their own and wait: once the
 * owner opened the genuine email — or a mail scanner fetched the link for them
 * — the account was active with the stranger's password still on it. Sent the
 * other way, a person's own link signed whoever opened it into their account.
 *
 * The rule: a link takes effect only in a browser already tied to the account
 * it names. A browser is tied to an account by either of
 *
 *   - an account claim: a signed cookie this API hands out when the browser
 *     creates the account, or submits its current password and is turned away
 *     only because the address is unverified;
 *   - a live session for it (an account created through an OAuth provider that
 *     did not vouch for the address is signed in but unverified).
 *
 * Opened anywhere else, the link changes nothing: the address stays unverified
 * and nobody is signed in. The request is sent back to the web app with
 * `VERIFICATION_UNRECOGNIZED_BROWSER`, which explains the two ways forward —
 * open the link where the account was created, or sign in here first.
 *
 * A claim names one account and one password. It stops working when that
 * password is replaced (a reset is how a mailbox owner takes an account over
 * from whoever registered it), and after `ttlSeconds`.
 *
 * Nothing here is destructive, on purpose. Links are fetched by scanners and
 * previewers that carry no cookies; a rule that reacted to such a request by
 * removing the password would lock people out of accounts they created.
 *
 * What this relies on, in Better Auth: its origin check refuses cross-site
 * requests to `/sign-up/email` and `/sign-in/email`, so another site cannot
 * make someone's browser collect a claim for a password that site chose. That
 * check must stay on (`advanced.disableOriginCheck` unset). The claim is bound
 * to the password hash read just after the sign-in check, so a sign-in racing
 * a password reset could earn a claim for the new password; it is still
 * useless without the mailed link.
 */

export const SIGN_UP_PATH = "/sign-up/email";
export const SIGN_IN_PATH = "/sign-in/email";
export const VERIFY_EMAIL_PATH = "/verify-email";

export const ACCOUNT_CLAIM_PLUGIN_ID = "account-claim";
/** Sent as `__Host-account_claim` wherever cookies are Secure. */
export const ACCOUNT_CLAIM_COOKIE = "account_claim";

export interface AccountClaimOptions {
  /** How long a claim lasts. Use the lifetime of a verification link. */
  ttlSeconds: number;
  /** The web page a refused browser is sent to, with `?error=` appended. */
  refusalUrl: string;
}

interface AccountClaim {
  userId: string;
  /** Fingerprint of the password hash the claim was issued against. */
  credential: string;
  /** Seconds since the epoch. */
  expiresAt: number;
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** A key of its own, so a claim is never interchangeable with another token. */
function claimKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("account-claim/v1").digest();
}

function mac(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("base64url");
}

function sameString(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Keyed, so the cookie says nothing about the stored hash. */
function credentialFingerprint(key: Buffer, userId: string, passwordHash: string): string {
  return mac(key, `credential:${userId}:${passwordHash}`);
}

function seal(key: Buffer, claim: AccountClaim): string {
  const payload = Buffer.from(
    JSON.stringify([claim.userId, claim.credential, claim.expiresAt]),
  ).toString("base64url");
  return `${payload}.${mac(key, payload)}`;
}

/** The claim in a cookie value, or null if it is missing, forged or expired. */
function open(key: Buffer, value: string | null, now: number): AccountClaim | null {
  if (!value) return null;
  const split = value.lastIndexOf(".");
  if (split <= 0) return null;
  const payload = value.slice(0, split);
  if (!sameString(mac(key, payload), value.slice(split + 1))) return null;

  let fields: unknown;
  try {
    fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(fields)) return null;
  const [userId, credential, expiresAt] = fields as unknown[];
  if (typeof userId !== "string" || typeof credential !== "string") return null;
  if (typeof expiresAt !== "number" || expiresAt <= now) return null;
  return { userId, credential, expiresAt };
}

function claimCookie(ctx: GenericEndpointContext) {
  // Secure exactly when the session cookie is.
  const secure = ctx.context.authCookies.sessionToken.attributes.secure === true;
  return {
    // `__Host-` pins the cookie to this exact host over HTTPS, so a sibling
    // subdomain cannot plant a claim in somebody's browser.
    name: secure ? `__Host-${ACCOUNT_CLAIM_COOKIE}` : ACCOUNT_CLAIM_COOKIE,
    attributes: { httpOnly: true, secure, sameSite: "lax" as const, path: "/" },
  };
}

function readClaim(ctx: GenericEndpointContext, key: Buffer, now: number): AccountClaim | null {
  return open(key, ctx.getCookie(claimCookie(ctx).name), now);
}

function writeClaim(ctx: GenericEndpointContext, key: Buffer, claim: AccountClaim, now: number) {
  const cookie = claimCookie(ctx);
  ctx.setCookie(cookie.name, seal(key, claim), {
    ...cookie.attributes,
    maxAge: Math.max(claim.expiresAt - now, 0),
  });
}

function passwordHashOf(accounts: { providerId: string; password?: string | null }[]) {
  return accounts.find((account) => account.providerId === "credential")?.password || null;
}

/** True while the claim's password is still the account's password. */
function matchesPassword(key: Buffer, claim: AccountClaim, passwordHash: string | null): boolean {
  return (
    passwordHash !== null &&
    sameString(credentialFingerprint(key, claim.userId, passwordHash), claim.credential)
  );
}

/** The user id in a successful sign-up response, real or synthetic. */
function signedUpUserId(returned: unknown): string | null {
  if (!returned || typeof returned !== "object" || isAPIError(returned)) return null;
  const id = (returned as { user?: { id?: unknown } }).user?.id;
  return typeof id === "string" && id ? id : null;
}

/**
 * The claim this browser already holds, if it is still good for the account
 * that owns `email`. Submitting the sign-up form a second time must not cancel
 * the proof the first submission earned.
 */
async function heldClaimFor(
  ctx: GenericEndpointContext,
  key: Buffer,
  email: unknown,
  now: number,
): Promise<AccountClaim | null> {
  const held = readClaim(ctx, key, now);
  if (!held || typeof email !== "string") return null;
  const owner = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  if (!owner || owner.user.id !== held.userId) return null;
  return matchesPassword(key, held, passwordHashOf(owner.accounts)) ? held : null;
}

export function createAccountClaim(options: AccountClaimOptions) {
  /**
   * Accounts each in-flight verification request is tied to. Filled in by the
   * hook below, which has the cookies and the database, and read by
   * `beforeEmailVerification`, which Better Auth hands only the request. A
   * request missing from here is tied to nothing.
   */
  const tiedAccounts = new WeakMap<Request, ReadonlySet<string>>();

  /** `/sign-up/email` answered: hand this browser its claim. */
  const claimOnSignUp = createAuthMiddleware(async (ctx) => {
    const userId = signedUpUserId(ctx.context.returned);
    if (!userId) return;

    const key = claimKey(ctx.context.secret);
    const now = nowSeconds();
    const passwordHash = passwordHashOf(await ctx.context.internalAdapter.findAccounts(userId));

    if (passwordHash) {
      const credential = credentialFingerprint(key, userId, passwordHash);
      writeClaim(ctx, key, { userId, credential, expiresAt: now + options.ttlSeconds }, now);
      return;
    }

    // The address was already registered. Better Auth answered exactly as it
    // does for a new one, with a made-up user, changed nothing and sent no
    // mail. The cookie has to keep that secret too, so one is set here as
    // well — but it names the made-up user and matches no account. It must
    // not be a claim on the existing account: this browser has not shown that
    // it knows that account's password.
    const claim = (await heldClaimFor(ctx, key, (ctx.body as { email?: unknown })?.email, now)) ?? {
      userId,
      credential: credentialFingerprint(key, userId, ""),
      expiresAt: now + options.ttlSeconds,
    };
    writeClaim(ctx, key, claim, now);
  });

  /**
   * `/sign-in/email` refused with "email not verified". That refusal comes
   * after the password check, so this browser has just proved it knows the
   * password — which is how a second device earns a claim.
   */
  const claimOnUnverifiedSignIn = createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned;
    if (!isAPIError(returned) || returned.body?.code !== "EMAIL_NOT_VERIFIED") return;
    const email = (ctx.body as { email?: unknown })?.email;
    if (typeof email !== "string") return;

    const found = await ctx.context.internalAdapter.findUserByEmail(email, {
      includeAccounts: true,
    });
    const passwordHash = found ? passwordHashOf(found.accounts) : null;
    if (!found || !passwordHash) return;

    const key = claimKey(ctx.context.secret);
    const now = nowSeconds();
    const credential = credentialFingerprint(key, found.user.id, passwordHash);
    writeClaim(
      ctx,
      key,
      { userId: found.user.id, credential, expiresAt: now + options.ttlSeconds },
      now,
    );
  });

  /** `/verify-email` is about to run: work out which accounts this browser is tied to. */
  const recordTiedAccounts = createAuthMiddleware(async (ctx) => {
    if (!ctx.request) return;
    const tied = new Set<string>();

    const key = claimKey(ctx.context.secret);
    const claim = readClaim(ctx, key, nowSeconds());
    if (claim) {
      const accounts = await ctx.context.internalAdapter.findAccounts(claim.userId);
      if (matchesPassword(key, claim, passwordHashOf(accounts))) tied.add(claim.userId);
    }

    // Asked of the session store, not the cookie cache: a session that was
    // revoked a minute ago ties this browser to nothing.
    const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
    if (session) tied.add(session.user.id);

    tiedAccounts.set(ctx.request, tied);
  });

  /**
   * Better Auth calls this once the token has checked out, immediately before
   * it marks the address verified. Throwing is what stops it.
   */
  async function beforeEmailVerification(user: User, request?: Request): Promise<void> {
    if (request && tiedAccounts.get(request)?.has(user.id)) return;

    // Always the web app's own page, never the link's callbackURL: whoever
    // requested the mail chose that, and could pick one that hides the error
    // (a fragment, an `error` of its own) or leads nowhere useful.
    throw new APIError("FOUND", undefined, {
      location: `${options.refusalUrl}?error=${VERIFICATION_UNRECOGNIZED_BROWSER}`,
    });
  }

  const plugin = {
    id: ACCOUNT_CLAIM_PLUGIN_ID,
    hooks: {
      before: [{ matcher: (ctx) => ctx.path === VERIFY_EMAIL_PATH, handler: recordTiedAccounts }],
      after: [
        { matcher: (ctx) => ctx.path === SIGN_UP_PATH, handler: claimOnSignUp },
        { matcher: (ctx) => ctx.path === SIGN_IN_PATH, handler: claimOnUnverifiedSignIn },
      ],
    },
  } satisfies BetterAuthPlugin;

  return { plugin, beforeEmailVerification };
}

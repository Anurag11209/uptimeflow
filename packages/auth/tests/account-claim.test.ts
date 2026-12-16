import { createHash, randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { VERIFICATION_UNRECOGNIZED_BROWSER } from "@backend-uptime/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/index.js";

/**
 * Regression: a verification link activated the account for whoever opened it,
 * whoever had created it.
 *
 * Anyone could register another person's address with a password of their
 * own. The genuine email then went to the real owner, and when they opened it
 * (or their mail scanner fetched it) the account became active with the
 * stranger's password still working. In the other direction, a person could
 * pass on their own link and have whoever opened it signed in to their account.
 *
 * A link now takes effect only in a browser already tied to the account: the
 * one that created it, or one that has since signed in with its password.
 *
 * Everything below goes through the real HTTP handler, built from the options
 * `createAuth` produces — only the database, Redis, the mail queue and the
 * password hasher are stand-ins. Each `Browser` keeps its own cookies, as
 * separate people do.
 */

const API = "https://api.example.test";
const WEB = "https://app.example.test";
const LANDING = `${WEB}/verify-email`;
const REFUSED = `${LANDING}?error=${VERIFICATION_UNRECOGNIZED_BROWSER}`;

const OWNER = "owner@example.test";
const STRANGER_PASSWORD = "chosen by a stranger 1";
const OWNER_PASSWORD = "chosen by the owner 22";

interface Mail {
  template: string;
  to: string;
  verifyUrl?: string;
  resetUrl?: string;
}

type Handler = (request: Request) => Promise<Response>;
type Options = ReturnType<typeof createAuth>["options"];

/**
 * A salted digest in place of scrypt. Hashing strength has no bearing on which
 * browser holds which claim, and real scrypt here takes long enough to starve
 * the other auth test files running alongside. What the rule does depend on is
 * kept: a new password gives a new stored hash.
 */
const digest = (salt: string, password: string) =>
  createHash("sha256").update(`${salt}:${password}`).digest("hex");
const fastPasswords = {
  hash: async (password: string) => {
    const salt = randomBytes(8).toString("hex");
    return `${salt}:${digest(salt, password)}`;
  },
  verify: async ({ hash, password }: { hash: string; password: string }) => {
    const [salt = "", stored] = hash.split(":");
    return digest(salt, password) === stored;
  },
};

function makeStack(change: (production: Options) => Partial<Options> = () => ({})) {
  const mail: Mail[] = [];
  const { database: _prisma, secondaryStorage: _redis, ...configured } = createAuth({
    prisma: {} as never,
    redis: {} as never,
    emailQueue: {
      add: async (_template: string, job: Mail) => {
        mail.push(job);
        return { id: String(mail.length) };
      },
    } as never,
    secret: "s".repeat(32),
    baseUrl: API,
    webUrl: WEB,
    isProduction: true,
  }).options;
  const production = {
    ...configured,
    emailAndPassword: { ...configured.emailAndPassword!, password: fastPasswords },
  };

  const db = {
    user: [] as { id: string; email: string; emailVerified: boolean }[],
    session: [],
    account: [],
    verification: [],
    organization: [],
    member: [],
    invitation: [],
    twoFactor: [],
  };

  const build = (extra: Partial<Options> = {}) =>
    betterAuth({
      ...production,
      database: memoryAdapter(db as never),
      rateLimit: { enabled: false },
      // Better Auth switches its origin and CSRF checks off under a test
      // runner. They are part of what is being tested, so switch them back on.
      advanced: { ...production.advanced, disableOriginCheck: false },
      ...extra,
    } as Options);

  const auth = build(change(production as Options));
  const user = (email: string) => db.user.find((row) => row.email === email);
  const verified = (email: string) => user(email)?.emailVerified === true;

  /** The most recent link of that kind mailed to the address. */
  const mailed = (template: string, to: string) => {
    const job = mail.filter((m) => m.template === template && m.to === to).at(-1);
    const url = job?.verifyUrl ?? job?.resetUrl;
    if (!url) throw new Error(`no ${template} mail was sent to ${to}`);
    return url;
  };

  return { handler: auth.handler as Handler, build, production: production as Options, mail, user, verified, mailed };
}

type Stack = ReturnType<typeof makeStack>;

/**
 * A request as the API hands it to Better Auth: every `clone()` is rebuilt
 * from the same bytes (apps/api, cloneable-auth-request.ts). The sign-up
 * handler clones twice, and on Node 22 a native second clone throws once the
 * first has been garbage-collected.
 */
function apiRequest(url: string, init: RequestInit): Request {
  const request = new Request(url, init);
  Object.defineProperty(request, "clone", { value: () => apiRequest(url, init) });
  return request;
}

/** One person's browser: its own cookie jar, talking to the API. */
class Browser {
  private readonly jar = new Map<string, string>();

  constructor(private readonly handler: Handler) {}

  private async send(
    url: string,
    init: RequestInit & { headers: Record<string, string> },
    handler: Handler = this.handler,
  ) {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) {
      headers.set("cookie", [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    const response = await handler(apiRequest(url, { ...init, headers }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1);
      if (value === "" || /;\s*max-age=0\b/i.test(cookie)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return response;
  }

  /** A request from the web app's own pages. */
  post(path: string, body: unknown, handler?: Handler) {
    return this.send(
      `${API}/api/auth${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: WEB,
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
        },
        body: JSON.stringify(body),
      },
      handler,
    );
  }

  /** Following a link from a mail client: a top-level navigation. */
  open(url: string) {
    return this.send(url, {
      method: "GET",
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
  }

  signUp(email: string, password: string) {
    return this.post("/sign-up/email", { name: "Someone", email, password, callbackURL: LANDING });
  }

  /** `handler` lets a test sign in through a differently configured instance. */
  signIn(email: string, password: string, handler?: Handler) {
    return this.post("/sign-in/email", { email, password }, handler);
  }

  /** The signed-in user, as the API sees this browser. */
  async whoAmI(): Promise<string | null> {
    const response = await this.send(`${API}/api/auth/get-session`, {
      method: "GET",
      headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" },
    });
    const body = (await response.json()) as { user?: { email?: string } } | null;
    return body?.user?.email ?? null;
  }

  cookie(name: string) {
    return this.jar.get(name);
  }

  setCookie(name: string, value: string) {
    this.jar.set(name, value);
  }
}

const CLAIM = "__Host-account_claim";

/** Take the account over the way a mailbox owner can: with a mailed reset link. */
async function resetPassword(stack: Stack, browser: Browser, email: string, password: string) {
  await browser.post("/request-password-reset", { email, redirectTo: `${WEB}/reset-password` });
  const token = new URL(stack.mailed("reset_password", email)).pathname.split("/").at(-1);
  const response = await browser.post("/reset-password", { newPassword: password, token });
  expect(response.status).toBe(200);
}

async function expectRefused(response: Response) {
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(REFUSED);
  // Refused means nothing was handed out either.
  expect(response.headers.getSetCookie().join("\n")).not.toContain("session_token");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a verification link opened by someone who did not create the account", () => {
  it("does not activate an account a stranger registered with the owner's address", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);
    const owner = new Browser(stack.handler);

    expect((await stranger.signUp(OWNER, STRANGER_PASSWORD)).status).toBe(200);

    // The owner opens the genuine email. A mail scanner fetching the link for
    // them sends this very request: a GET carrying no cookies.
    await expectRefused(await owner.open(stack.mailed("verify_email", OWNER)));

    expect(stack.verified(OWNER)).toBe(false);
    expect(await owner.whoAmI()).toBeNull();
    expect(stack.mail.some((m) => m.template === "welcome")).toBe(false);

    // The point of it all: the stranger's password still opens nothing.
    const attempt = await stranger.signIn(OWNER, STRANGER_PASSWORD);
    expect(attempt.status).toBe(403);
    expect(await stranger.whoAmI()).toBeNull();
  });

  it("does not activate it when the owner had tried to sign up too", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);
    const owner = new Browser(stack.handler);

    await stranger.signUp(OWNER, STRANGER_PASSWORD);
    // The owner signs up as well and is told to check their inbox, exactly as
    // for a new address. The only link in that inbox is the stranger's.
    expect((await owner.signUp(OWNER, OWNER_PASSWORD)).status).toBe(200);

    await expectRefused(await owner.open(stack.mailed("verify_email", OWNER)));

    expect(stack.verified(OWNER)).toBe(false);
    expect((await stranger.signIn(OWNER, STRANGER_PASSWORD)).status).toBe(403);
  });

  it("does not sign whoever opens it in to the sender's account", async () => {
    const stack = makeStack();
    const sender = new Browser(stack.handler);
    const recipient = new Browser(stack.handler);
    const senderAddress = "sender@example.test";

    // Someone registers their own address and passes the link on.
    await sender.signUp(senderAddress, STRANGER_PASSWORD);

    await expectRefused(await recipient.open(stack.mailed("verify_email", senderAddress)));
    expect(await recipient.whoAmI()).toBeNull();
  });

  it("is sent to the web app's own page whatever return address the link carries", async () => {
    // Whoever asks for the mail picks the link's return address. A refusal
    // must not follow it: it could hide the error or lead nowhere.
    const returnAddresses = [`${LANDING}#welcome`, `${LANDING}?error=`, `${WEB}/dashboard`, "/", undefined];
    for (const returnTo of returnAddresses) {
      const stack = makeStack();
      const signUp = await new Browser(stack.handler).post("/sign-up/email", {
        name: "Someone",
        email: OWNER,
        password: STRANGER_PASSWORD,
        ...(returnTo === undefined ? {} : { callbackURL: returnTo }),
      });
      expect(signUp.status).toBe(200);

      await expectRefused(await new Browser(stack.handler).open(stack.mailed("verify_email", OWNER)));
      expect(stack.verified(OWNER)).toBe(false);
    }
  });

  it("without the check, the stranger's password opens the owner's account (the gap this closes)", async () => {
    const stack = makeStack((production) => ({
      emailVerification: { ...production.emailVerification, beforeEmailVerification: undefined },
    }));
    const stranger = new Browser(stack.handler);
    const owner = new Browser(stack.handler);

    await stranger.signUp(OWNER, STRANGER_PASSWORD);
    const response = await owner.open(stack.mailed("verify_email", OWNER));
    expect(response.headers.get("location")).toBe(LANDING);

    expect(stack.verified(OWNER)).toBe(true);
    expect((await stranger.signIn(OWNER, STRANGER_PASSWORD)).status).toBe(200);
    expect(await stranger.whoAmI()).toBe(OWNER);
  });
});

describe("the person who created the account", () => {
  it("is verified and signed in by opening the link in the same browser", async () => {
    const stack = makeStack();
    const owner = new Browser(stack.handler);

    await owner.signUp(OWNER, OWNER_PASSWORD);
    const response = await owner.open(stack.mailed("verify_email", OWNER));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(LANDING);
    expect(stack.verified(OWNER)).toBe(true);
    expect(await owner.whoAmI()).toBe(OWNER);
    expect(stack.mail.filter((m) => m.template === "welcome")).toHaveLength(1);

    // And the password works from anywhere afterwards.
    expect((await new Browser(stack.handler).signIn(OWNER, OWNER_PASSWORD)).status).toBe(200);
  });

  it("can finish on another device by signing in there first", async () => {
    const stack = makeStack();
    const laptop = new Browser(stack.handler);
    const phone = new Browser(stack.handler);

    await laptop.signUp(OWNER, OWNER_PASSWORD);
    const link = stack.mailed("verify_email", OWNER);

    // The mail is read on the phone, which the API has never seen.
    await expectRefused(await phone.open(link));

    // A wrong password earns nothing.
    expect((await phone.signIn(OWNER, "not the password at all")).status).toBe(401);
    await expectRefused(await phone.open(link));

    // The right one is still turned away as unverified, but ties the phone to
    // the account — and then the same link works.
    expect((await phone.signIn(OWNER, OWNER_PASSWORD)).status).toBe(403);
    const response = await phone.open(link);

    expect(response.headers.get("location")).toBe(LANDING);
    expect(stack.verified(OWNER)).toBe(true);
    expect(await phone.whoAmI()).toBe(OWNER);
  });

  it("is not locked out by submitting the sign-up form twice", async () => {
    const stack = makeStack();
    const owner = new Browser(stack.handler);

    await owner.signUp(OWNER, OWNER_PASSWORD);
    await owner.signUp(OWNER, OWNER_PASSWORD);

    const response = await owner.open(stack.mailed("verify_email", OWNER));
    expect(response.headers.get("location")).toBe(LANDING);
    expect(stack.verified(OWNER)).toBe(true);
  });

  it("can take the account back from a stranger with a password reset", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);
    const owner = new Browser(stack.handler);

    await stranger.signUp(OWNER, STRANGER_PASSWORD);
    await resetPassword(stack, owner, OWNER, OWNER_PASSWORD);

    // Signing in with the new password ties the owner's browser to the
    // account; a fresh link then verifies it.
    expect((await owner.signIn(OWNER, OWNER_PASSWORD)).status).toBe(403);
    await owner.post("/send-verification-email", { email: OWNER, callbackURL: LANDING });
    const response = await owner.open(stack.mailed("verify_email", OWNER));

    expect(response.headers.get("location")).toBe(LANDING);
    expect(stack.verified(OWNER)).toBe(true);
    expect(await owner.whoAmI()).toBe(OWNER);
    expect((await stranger.signIn(OWNER, STRANGER_PASSWORD)).status).toBe(401);
  });
});

describe("an account claim", () => {
  it("does not open a different account", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);

    // A valid claim, but on the stranger's own account.
    await stranger.signUp("stranger@example.test", STRANGER_PASSWORD);
    expect(stranger.cookie(CLAIM)).toBeTruthy();

    await new Browser(stack.handler).signUp(OWNER, OWNER_PASSWORD);

    await expectRefused(await stranger.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });

  it("stops working once the password it was issued for has been replaced", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);

    await stranger.signUp(OWNER, STRANGER_PASSWORD);
    await resetPassword(stack, new Browser(stack.handler), OWNER, OWNER_PASSWORD);

    // Even holding a link, the stranger's browser is no longer tied to it.
    await expectRefused(await stranger.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });

  it("expires with the link it was issued alongside", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T09:00:00Z"));
    const stack = makeStack();
    const owner = new Browser(stack.handler);
    await owner.signUp(OWNER, OWNER_PASSWORD);

    // Fifty minutes on, somebody asks for another link (no sign-in needed for
    // that); it is opened after the hour is up.
    vi.setSystemTime(new Date("2026-01-01T09:50:00Z"));
    await new Browser(stack.handler).post("/send-verification-email", {
      email: OWNER,
      callbackURL: LANDING,
    });
    vi.setSystemTime(new Date("2026-01-01T10:01:00Z"));

    await expectRefused(await owner.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });

  /** Rewrite the claim's fields in place, keeping the signature it came with. */
  function editClaim(browser: Browser, edit: (fields: [string, string, number]) => void) {
    const [payload = "", signature = ""] = browser.cookie(CLAIM)!.split(".");
    const fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    edit(fields);
    browser.setCookie(CLAIM, `${Buffer.from(JSON.stringify(fields)).toString("base64url")}.${signature}`);
  }

  it("cannot be edited to name another account", async () => {
    const stack = makeStack();
    const stranger = new Browser(stack.handler);
    await stranger.signUp("stranger@example.test", STRANGER_PASSWORD);
    await new Browser(stack.handler).signUp(OWNER, OWNER_PASSWORD);

    const ownerId = stack.user(OWNER)!.id;
    editClaim(stranger, (fields) => {
      fields[0] = ownerId;
    });

    await expectRefused(await stranger.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });

  it("cannot have its expiry pushed back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T09:00:00Z"));
    const stack = makeStack();
    const browser = new Browser(stack.handler);
    await browser.signUp(OWNER, STRANGER_PASSWORD);

    vi.setSystemTime(new Date("2026-01-01T09:50:00Z"));
    await new Browser(stack.handler).post("/send-verification-email", {
      email: OWNER,
      callbackURL: LANDING,
    });
    vi.setSystemTime(new Date("2026-01-01T10:01:00Z"));

    // Everything else about the claim is genuine; only the date is changed.
    editClaim(browser, (fields) => {
      fields[2] += 24 * 60 * 60;
    });

    await expectRefused(await browser.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });
});

describe("an account that is signed in but not verified", () => {
  // What an account created through an OAuth provider that did not vouch for
  // the address looks like. Password sign-in is refused before verification,
  // so the session comes from a second instance over the same data that does
  // not require it.
  function withSession(stack: Stack) {
    return stack.build({
      emailAndPassword: { ...stack.production.emailAndPassword!, requireEmailVerification: false },
    }).handler as Handler;
  }

  it("is verified from the browser holding its session", async () => {
    const stack = makeStack();
    await new Browser(stack.handler).signUp(OWNER, OWNER_PASSWORD);

    const signedIn = new Browser(stack.handler);
    expect((await signedIn.signIn(OWNER, OWNER_PASSWORD, withSession(stack))).status).toBe(200);
    expect(signedIn.cookie(CLAIM)).toBeUndefined();

    const response = await signedIn.open(stack.mailed("verify_email", OWNER));
    expect(response.headers.get("location")).toBe(LANDING);
    expect(stack.verified(OWNER)).toBe(true);
  });

  it("is not verified from a browser signed in to some other account", async () => {
    const stack = makeStack();
    const other = "other@example.test";
    await new Browser(stack.handler).signUp(OWNER, OWNER_PASSWORD);
    await new Browser(stack.handler).signUp(other, STRANGER_PASSWORD);

    const signedIn = new Browser(stack.handler);
    expect((await signedIn.signIn(other, STRANGER_PASSWORD, withSession(stack))).status).toBe(200);

    await expectRefused(await signedIn.open(stack.mailed("verify_email", OWNER)));
    expect(stack.verified(OWNER)).toBe(false);
  });
});

describe("what the sign-up response gives away", () => {
  it("sets the same cookie whether or not the address was already registered", async () => {
    const stack = makeStack();
    const first = await new Browser(stack.handler).signUp(OWNER, OWNER_PASSWORD);
    const again = await new Browser(stack.handler).signUp(OWNER, STRANGER_PASSWORD);

    const shape = (response: Response) =>
      response.headers.getSetCookie().map((cookie) => {
        const [pair = "", ...attributes] = cookie.split(";");
        const [name, value = ""] = pair.split("=");
        return { name, length: value.length, attributes: attributes.join(";") };
      });

    expect(shape(first)).toHaveLength(1);
    expect(shape(first)[0]).toMatchObject({ name: CLAIM });
    expect(shape(first)[0]!.attributes).toBe(" Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax");
    expect(shape(again)).toEqual(shape(first));
  });
});

describe("another site cannot make a browser collect a claim", () => {
  // The rule leans on this: a claim only ever reaches a browser that
  // submitted the password itself. These pin the Better Auth behaviour that
  // guarantees it.
  const from = (handler: Handler, path: string, headers: Record<string, string>, body: string) =>
    handler(apiRequest(`${API}/api/auth${path}`, { method: "POST", headers, body }));

  const credentials = { name: "Someone", email: OWNER, password: STRANGER_PASSWORD };

  it.each(["/sign-up/email", "/sign-in/email"])("%s refuses a cross-site script", async (path) => {
    const stack = makeStack();
    await new Browser(stack.handler).signUp(OWNER, STRANGER_PASSWORD);

    const response = await from(
      stack.handler,
      path,
      {
        "content-type": "application/json",
        origin: "https://elsewhere.example",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
      },
      JSON.stringify(credentials),
    );

    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each(["/sign-up/email", "/sign-in/email"])("%s refuses a cross-site form", async (path) => {
    const stack = makeStack();
    await new Browser(stack.handler).signUp(OWNER, STRANGER_PASSWORD);

    const response = await from(
      stack.handler,
      path,
      {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://elsewhere.example",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
      },
      new URLSearchParams(credentials).toString(),
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

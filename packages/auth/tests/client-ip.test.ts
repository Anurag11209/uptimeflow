import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { CLIENT_IP_HEADER } from "@backend-uptime/shared";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/index.js";

/**
 * Regression: the auth rate limiter counted attempts per client address, and
 * took that address from `CF-Connecting-IP` or the first `X-Forwarded-For`
 * value — both written by the caller. Changing the header on every request
 * gave an unlimited number of password (and two-factor code) guesses.
 *
 * The address is now read from one header only, which the API fills in from
 * its own trusted-proxy computation and which a client cannot set.
 */

const BASE = "http://localhost:4000";
const EMAIL = "owner@example.com";

// Better Auth keeps its in-memory rate-limit counters per process, not per
// instance, so every case below uses an address of its own.
let lastAddress = 0;
const freshAddress = () => `198.51.100.${++lastAddress}`;

/** The production options, built with stand-ins for the infrastructure. */
const production = createAuth({
  prisma: {} as never,
  redis: {} as never,
  emailQueue: {} as never,
  secret: "s".repeat(32),
  baseUrl: BASE,
  webUrl: "http://localhost:3000",
  isProduction: true,
});

function makeAuth(ipAddressHeaders: string[]) {
  const db = { user: [], session: [], account: [], verification: [], rateLimit: [] };
  const auth = betterAuth({
    baseURL: BASE,
    secret: "s".repeat(32),
    database: memoryAdapter(db as never),
    emailAndPassword: { enabled: true },
    // Better Auth's defaults allow 3 sign-in attempts per 10 seconds per address.
    rateLimit: { enabled: true, storage: "memory" },
    advanced: { ipAddress: { ipAddressHeaders } },
  });
  return { auth, db: db as { session: { ipAddress?: string | null }[] } };
}

type Auth = ReturnType<typeof makeAuth>["auth"];

function signIn(auth: Auth, password: string, headers: Record<string, string>) {
  return auth.handler(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, ...headers },
      body: JSON.stringify({ email: EMAIL, password }),
    }),
  );
}

/** What a caller trying to look like a new client on every request sends. */
const spoofed = (n: number) => ({
  "x-forwarded-for": `203.0.113.${n}`,
  "cf-connecting-ip": `203.0.113.${n}`,
  "x-real-ip": `203.0.113.${n}`,
});

async function guessPasswords(auth: Auth, headers: (n: number) => Record<string, string>) {
  await auth.api.signUpEmail({ body: { name: "Owner", email: EMAIL, password: "the real password" } });
  const statuses: number[] = [];
  for (let n = 1; n <= 6; n++) {
    statuses.push((await signIn(auth, `guess number ${n}`, headers(n))).status);
  }
  return statuses;
}

describe("the address Better Auth counts attempts under", () => {
  it("is read only from the header the API sets", () => {
    expect(production.options.advanced?.ipAddress?.ipAddressHeaders).toEqual([CLIENT_IP_HEADER]);
  });

  it("is rate limited in production", () => {
    expect(production.options.rateLimit?.enabled).toBe(true);
  });
});

describe("password guessing with a different forwarded address on every request", () => {
  it("is stopped: the trusted address stays the same, so the attempts add up", async () => {
    const { auth } = makeAuth(production.options.advanced!.ipAddress!.ipAddressHeaders!);
    const client = freshAddress();

    const statuses = await guessPasswords(auth, (n) => ({
      ...spoofed(n),
      [CLIENT_IP_HEADER]: client,
    }));

    expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
  });

  it("was not stopped when the address came from the caller's own headers", async () => {
    // The configuration this replaces. Kept as a control so the test above is
    // known to exercise the limiter rather than pass for some other reason.
    const { auth } = makeAuth(["cf-connecting-ip", "x-forwarded-for"]);
    const client = freshAddress();

    const statuses = await guessPasswords(auth, (n) => ({
      ...spoofed(n),
      [CLIENT_IP_HEADER]: client,
    }));

    expect(statuses).toEqual([401, 401, 401, 401, 401, 401]);
  });

  it("does not let one client use up another's attempts", async () => {
    const { auth } = makeAuth(production.options.advanced!.ipAddress!.ipAddressHeaders!);
    const attacker = freshAddress();
    const statuses = await guessPasswords(auth, () => ({ [CLIENT_IP_HEADER]: attacker }));
    expect(statuses.at(-1)).toBe(429);

    const other = await signIn(auth, "the real password", { [CLIENT_IP_HEADER]: freshAddress() });

    expect(other.status).toBe(200);
  });
});

describe("the address recorded on a session", () => {
  it("is the trusted one, not the forwarded one", async () => {
    const { auth, db } = makeAuth(production.options.advanced!.ipAddress!.ipAddressHeaders!);
    await auth.api.signUpEmail({ body: { name: "Owner", email: EMAIL, password: "the real password" } });
    db.session.length = 0;
    const client = freshAddress();

    const response = await signIn(auth, "the real password", {
      ...spoofed(7),
      [CLIENT_IP_HEADER]: client,
    });

    expect(response.status).toBe(200);
    expect(db.session.map((s) => s.ipAddress)).toEqual([client]);
  });
});

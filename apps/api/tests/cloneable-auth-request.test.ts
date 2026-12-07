import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import {
  toCloneableRequest,
  withCloneableRequest,
} from "../src/middleware/cloneable-auth-request.js";

/**
 * Signup returned 500 and sent no verification email, intermittently.
 *
 * Better Auth's sign-up route clones the request twice — once for the router
 * to parse, once to hand to `sendVerificationEmail`:
 *
 *     ...sendVerificationEmail({ user, url, token }, ctx.request?.clone())
 *
 * The clone is an ARGUMENT, so when it throws the callback is never called:
 * nothing is enqueued, no email is sent, and the throw surfaces as a 500 —
 * after the user row has already been committed. Observed in a live run at
 * better-auth 1.6.18 api/routes/sign-up.mjs:249:20, with `bodyUsed: true`.
 */

const BODY = JSON.stringify({
  name: "Probe",
  email: "probe@example.test",
  password: "not-a-real-secret-0001",
});

/** What toNodeHandler builds: a request whose body is a one-shot stream. */
function socketBackedRequest(): Request {
  return new Request("http://localhost:4000/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: Readable.toWeb(Readable.from([Buffer.from(BODY)])) as ReadableStream<Uint8Array>,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}

describe("the failure mode this guards against", () => {
  it("a plain Request cannot be cloned once its body is consumed", async () => {
    // The precondition the live stack trace showed: bodyUsed true, then clone.
    const req = socketBackedRequest();
    await req.text();
    expect(req.bodyUsed).toBe(true);
    expect(() => req.clone()).toThrowError(/unusable/i);
  });
});

describe("toCloneableRequest", () => {
  it("clones after the body has been consumed", async () => {
    const req = await toCloneableRequest(socketBackedRequest());
    await req.text();
    expect(req.bodyUsed).toBe(true);
    // This is the exact call that threw in production.
    expect(() => req.clone()).not.toThrow();
    await expect(req.clone().text()).resolves.toBe(BODY);
  });

  it("survives Better Auth's actual sequence: clone, read the clone, clone again", async () => {
    const req = await toCloneableRequest(socketBackedRequest());

    const forParsing = req.clone();
    await expect(forParsing.json()).resolves.toMatchObject({ email: "probe@example.test" });

    // The second clone — the one feeding sendVerificationEmail.
    const forCallback = req.clone();
    await expect(forCallback.text()).resolves.toBe(BODY);
  });

  it("makes clones of clones safe too", async () => {
    const req = await toCloneableRequest(socketBackedRequest());
    const once = req.clone();
    await once.text();
    expect(() => once.clone()).not.toThrow();
    await expect(once.clone().text()).resolves.toBe(BODY);
  });

  it("gives each clone independent bytes", async () => {
    const req = await toCloneableRequest(socketBackedRequest());
    const [a, b] = [req.clone(), req.clone()];
    await expect(a.text()).resolves.toBe(BODY);
    // Reading one clone must not empty another.
    await expect(b.text()).resolves.toBe(BODY);
  });

  it("preserves method, url and headers", async () => {
    const req = await toCloneableRequest(socketBackedRequest());
    expect(req.method).toBe("POST");
    expect(req.url).toBe("http://localhost:4000/api/auth/sign-up/email");
    expect(req.headers.get("content-type")).toBe("application/json");
  });

  it("leaves bodyless requests untouched", async () => {
    const get = new Request("http://localhost:4000/api/auth/get-session", { method: "GET" });
    expect(await toCloneableRequest(get)).toBe(get);
  });
});

describe("withCloneableRequest", () => {
  it("still delivers a parseable body to the handler", async () => {
    // The wrapper must not consume the body on Better Auth's behalf: the
    // handler is mounted before express.json() precisely so Better Auth can
    // parse its own.
    const handler = vi.fn(async (request: Request) => {
      const parsed = await request.json();
      return Response.json({ got: parsed.email });
    });

    const res = await withCloneableRequest(handler)(socketBackedRequest());
    expect(await res.json()).toEqual({ got: "probe@example.test" });
  });

  it("reaches the sendVerificationEmail callback, the thing that was lost", async () => {
    // Models the production call shape. `request.clone()` sits in the argument
    // list, so if it throws, sendVerificationEmail is never invoked and no
    // email is ever enqueued — which is exactly what happened.
    const sendVerificationEmail = vi.fn(async (_args: unknown, _req?: Request) => {});

    const signUpRoute = async (request: Request) => {
      const parsed = await request.clone().json(); // router parses
      await request.text(); // ...and the body gets consumed along the way
      await sendVerificationEmail({ email: parsed.email }, request.clone());
      return Response.json({ ok: true });
    };

    const res = await withCloneableRequest(signUpRoute)(socketBackedRequest());

    expect(res.status).toBe(200);
    expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
    expect(sendVerificationEmail.mock.calls[0]![1]).toBeInstanceOf(Request);
  });
});

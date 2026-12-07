import type { AuthHandler } from "../context.js";

/**
 * Makes the Request handed to Better Auth safe to clone after its body is read.
 *
 * Better Auth's sign-up route clones the incoming request TWICE: once so the
 * router can parse the JSON body, and again to pass to the
 * `sendVerificationEmail` callback (better-auth 1.6.18,
 * api/routes/sign-up.mjs:249):
 *
 *     await ctx.context.runInBackgroundOrAwait(
 *       ...sendVerificationEmail({ user, url, token }, ctx.request?.clone()));
 *
 * `ctx.request?.clone()` is an ARGUMENT, so it is evaluated before
 * `sendVerificationEmail` is called. When that clone throws, the callback never
 * runs at all — nothing is enqueued, no verification email is ever sent — and
 * the throw propagates as a 500. The user and credential rows are already
 * committed by then, so the account survives in a state nobody can verify or
 * sign in to: the signup looks broken, and a retry hits "email already exists".
 *
 * The clone throws `TypeError: unusable` when the body has been consumed
 * (undici refuses to clone a disturbed stream). A stream-backed request — what
 * `toNodeHandler` builds from the Node socket — can reach that state between
 * the two clones, which made the failure intermittent: roughly one signup in
 * twelve locally, and invisible in the other eleven.
 *
 * Buffering removes the stream, and therefore the race: the body is read once
 * here, and every clone is rebuilt from those same bytes. `clone()` becomes
 * total instead of partial, so it cannot fail however many times Better Auth
 * calls it or whatever order it reads in.
 *
 * Deliberately NOT a body parser. Better Auth must still parse its own body
 * (which is why the handler is mounted before `express.json()`); this only
 * changes the body from a one-shot stream into replayable bytes.
 */
export function withCloneableRequest(handler: AuthHandler): AuthHandler {
  return async (request) => handler(await toCloneableRequest(request));
}

/**
 * Returns an equivalent Request whose `clone()` always succeeds.
 *
 * Bodyless requests (GET /api/auth/get-session and friends) are returned
 * untouched: there is no stream to buffer and nothing that can go unusable.
 */
export async function toCloneableRequest(request: Request): Promise<Request> {
  if (!request.body || request.method === "GET" || request.method === "HEAD") {
    return request;
  }

  // The one and only read of the incoming stream.
  const bytes = await request.arrayBuffer();

  const build = (): Request => {
    const copy = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      // A fresh view per call: a consumer that reads one clone must not affect
      // the bytes another clone will see.
      body: bytes.slice(0),
    });
    // Clones of clones have to be safe too — Better Auth is free to clone
    // whatever it was handed, and a native clone here would reintroduce the
    // very failure this wrapper exists to remove.
    return asCloneable(copy, build);
  };

  return asCloneable(build(), build);
}

function asCloneable(request: Request, build: () => Request): Request {
  Object.defineProperty(request, "clone", {
    value: build,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return request;
}

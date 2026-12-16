import express, { type RequestHandler } from "express";

/**
 * Largest request body accepted on `/api/auth/*` — the same ceiling the JSON
 * API applies (`express.json({ limit: "1mb" })`). Auth payloads are a few
 * hundred bytes; nothing legitimate comes near it.
 */
export const AUTH_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * Reads the body of an auth request, up to a fixed size, before Better Auth
 * sees it.
 *
 * `/api/auth/*` is mounted ahead of `express.json()` because Better Auth
 * parses its own bodies, which left it the one place in the API with no size
 * limit at all: the Node adapter streams whatever arrives and
 * `withCloneableRequest` buffers every byte of it — for callers who have not
 * authenticated, and before Better Auth's rate limiter has run. A single
 * request could therefore make the API hold an arbitrarily large body in
 * memory.
 *
 * This applies the limit at the door. A declared `Content-Length` over the
 * limit is refused without reading anything; a chunked body is cut off as soon
 * as it crosses the limit. Either way the client gets 413 and the auth handler
 * is never invoked.
 *
 * It does not parse. The body is kept as text exactly as sent — whatever its
 * content type — and Better Auth's Node adapter replays that text as the
 * request body, so Better Auth still does all of its own parsing.
 *
 * Compressed bodies are refused (415) rather than inflated: no auth client
 * sends them, and inflating is how a small request becomes a large one.
 */
export function boundedAuthBody(limitBytes: number = AUTH_BODY_LIMIT_BYTES): RequestHandler {
  return express.text({ type: () => true, limit: limitBytes, inflate: false });
}

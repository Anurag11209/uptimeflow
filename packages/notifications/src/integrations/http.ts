import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { createSecureLookup, validateUrl, SsrfError, type SsrfOptions } from "../security/ssrf.js";

export interface DeliveryResult {
  ok: boolean;
  /** HTTP status, or 0 on a network/timeout error. */
  status: number;
  error?: string;
  /**
   * Value of the receiver's `x-message-id` response header, when it sends one.
   * Customer webhook receivers use it to hand back their own id for the
   * delivery, which we store on NotificationDelivery.providerMessageId so an
   * operator can correlate our record with theirs. Null when absent — most
   * receivers send nothing.
   */
  messageId?: string | null;
}

/** Subset of the WHATWG fetch signature, so tests can inject a stub. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
    redirect?: "follow" | "error" | "manual";
  },
) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
  /** Optional: a real Response has it, a minimal test stub may not. */
  headers?: { get(name: string): string | null };
}>;

export interface PostJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  /** SSRF policy override (e.g. allowPrivate for self-hosted/internal). */
  ssrf?: SsrfOptions;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** How much of an error response is kept for the delivery record. */
const ERROR_TEXT_CHARS = 500;

/**
 * How much of a non-2xx response body is read. 500 characters are at most
 * 1500 bytes of UTF-8; anything past this limit is discarded unread.
 */
const MAX_ERROR_BODY_BYTES = 4 * 1024;

/** Receivers hand back their own id here; both transports surface it. */
const MESSAGE_ID_HEADER = "x-message-id";

/** Read x-message-id from a WHATWG-style Headers object. */
function messageIdFromFetch(headers: { get(name: string): string | null } | undefined): string | null {
  const value = headers?.get(MESSAGE_ID_HEADER);
  return value && value.length > 0 ? value : null;
}

/** Read x-message-id from Node's IncomingHttpHeaders (keys are lowercased). */
function messageIdFromNode(headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers[MESSAGE_ID_HEADER];
  // A repeated header arrives as an array; the first value is the id.
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * POST a JSON body and normalize the outcome into a DeliveryResult. Never
 * throws: network errors, timeouts and non-2xx all come back as
 * `{ ok: false, status, error }` so the queue processor can decide on retries.
 */
export function postJson(
  url: string,
  body: unknown,
  options: PostJsonOptions = {},
): Promise<DeliveryResult> {
  return postRaw(url, JSON.stringify(body), options);
}

/**
 * POST a pre-serialized body — used when the exact bytes matter (e.g. an HMAC
 * signature must cover the same string that is sent). Same never-throws
 * contract as postJson.
 *
 * SSRF protection has two layers depending on the path:
 *
 *  - fetchImpl injected (tests): `validateUrl` runs synchronous checks only
 *    (protocol, credentials, hostname denylist, literal IPs). No DNS is
 *    needed since the stub never reaches the network.
 *
 *  - Production (no fetchImpl): uses Node's http/https with `createSecureLookup`
 *    as the `lookup` option. Validation happens at connect time on the pinned
 *    address, so DNS rebinding (TOCTOU) is structurally impossible — the socket
 *    connects to exactly the address that was validated.
 *    Redirects are never followed (Node's http/https does not auto-redirect),
 *    which also closes the redirect-as-SSRF-pivot attack.
 *
 * The destination is chosen by a tenant, so its response is bounded too:
 *
 *  - Time: one deadline covers the whole exchange. Node's `timeout` option only
 *    fires when the socket goes quiet, so a receiver that keeps sending —
 *    slowly, or without end — would otherwise hold a delivery slot forever.
 *  - Size: a 2xx is accepted on its status line and its body is not read; of
 *    any other response only the first few kilobytes are read, for the error
 *    text. The connection is dropped as soon as the outcome is known.
 */
export async function postRaw(
  url: string,
  body: string,
  options: PostJsonOptions = {},
): Promise<DeliveryResult> {
  // Sync check first — cheap rejection of bad protocols, embedded credentials,
  // hostname denylist entries, and literal private IPs.
  let parsed: URL;
  try {
    parsed = validateUrl(url, options.ssrf);
  } catch (err) {
    if (err instanceof SsrfError) return { ok: false, status: 0, error: err.message };
    throw err;
  }

  // ── Test path ──────────────────────────────────────────────────────────────
  // When a fetchImpl is injected the caller controls the network; we've already
  // done the sync URL validation above so just forward directly.
  if (options.fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const res = await options.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        body,
        signal: controller.signal,
        redirect: "error",
      });
      if (res.ok) {
        return { ok: true, status: res.status, messageId: messageIdFromFetch(res.headers) };
      }
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: text.slice(0, 500) || `HTTP ${res.status}` };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 0, error: message };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Production path ────────────────────────────────────────────────────────
  // Use Node's http/https with createSecureLookup so validation happens at
  // connect time on the pinned address.  This closes the DNS-rebinding TOCTOU
  // window that exists when assertSafeUrl + a second fetch() resolution are
  // used sequentially.
  const secureLookup = createSecureLookup(options.ssrf);
  const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outHeaders: Record<string, string | number> = {
    "content-type": "application/json",
    ...options.headers,
    "content-length": Buffer.byteLength(body),
  };

  return new Promise((resolve) => {
    let req: ClientRequest | undefined;
    let settled = false;
    const finish = (result: DeliveryResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
      // The outcome is known; whatever is still in flight is not read.
      req?.destroy();
    };
    const timedOut = (): void => finish({ ok: false, status: 0, error: "Request timed out" });

    // What to report if the deadline passes. Before a response arrives that is
    // a timeout; once a non-2xx status is in hand it is that status, with
    // whatever error text has arrived.
    let onDeadline = timedOut;
    const deadline = setTimeout(() => onDeadline(), timeoutMs);

    const onResponse = (res: IncomingMessage): void => {
      const status = res.statusCode ?? 0;
      if (status >= 200 && status < 300) {
        // Accepted. Nothing in the body is used, so none of it is read.
        finish({ ok: true, status, messageId: messageIdFromNode(res.headers) });
        return;
      }

      const chunks: Buffer[] = [];
      let received = 0;
      const fail = (): void => {
        const text = Buffer.concat(chunks).toString("utf8");
        finish({ ok: false, status, error: text.slice(0, ERROR_TEXT_CHARS) || `HTTP ${status}` });
      };
      onDeadline = fail;
      res.on("data", (chunk: Buffer) => {
        const room = MAX_ERROR_BODY_BYTES - received;
        if (room > 0) chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        received += chunk.length;
        if (received >= MAX_ERROR_BODY_BYTES) fail();
      });
      res.on("end", fail);
      // The receiver dropped the connection mid-body: the status still stands.
      res.on("error", fail);
    };

    try {
      req = requestFn(
        url,
        { method: "POST", headers: outHeaders, lookup: secureLookup, timeout: timeoutMs },
        onResponse,
      );
    } catch (err) {
      // http.request throws synchronously on input it will not send, such as a
      // header value with a line break. That is a failed delivery like any
      // other, not an exception for the caller.
      finish({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    req.on("timeout", timedOut);

    req.on("error", (err) => {
      finish({ ok: false, status: 0, error: err.message });
    });

    req.write(body);
    req.end();
  });
}

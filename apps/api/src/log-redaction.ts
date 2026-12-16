/**
 * Keeps credentials out of the request log.
 *
 * Every request is logged with its URL and headers. Several of those carry
 * something that lets the reader act as the caller:
 *
 *  - `X-API-Key` — an organization API key, valid until it is revoked;
 *  - `/api/auth/reset-password/<token>` — a password-reset token, logged when
 *    the emailed link is opened, which is before the token has been used;
 *  - `?token=…` on verification links, and `?code=…&state=…` on OAuth callbacks;
 *  - `Location` on the redirects those routes answer with, and `Referer` on the
 *    requests the page they lead to makes — both repeat the same URL.
 *
 * Logs are read by more people and more systems than the database is, and
 * kept for longer. Anything listed here is replaced before it is written.
 */

export const REDACTED = "[redacted]";

/** Headers whose value is a credential, or lets a request be replayed. */
const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "stripe-signature",
]);

/** The same by shape, so a header added later is covered without a change here. */
const SECRET_HEADER_SHAPE = /(?:^|-)(?:token|secret|password|signature|api-?key)$/;

/** Headers whose value is a URL that may carry a credential of its own. */
const URL_HEADERS = new Set(["referer", "location"]);

/** Query and route parameters that carry a credential wherever they appear. */
const SECRET_PARAMS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "secret",
  "password",
  "signature",
  "api_key",
  "apikey",
]);

/**
 * Query parameters that are credentials only in the sign-in flows: the OAuth
 * authorization `code` and `state`. Elsewhere `state` is an ordinary filter
 * (`/v1/…/monitors?state=PAUSED`) and is worth keeping in the log.
 */
const AUTH_ONLY_SECRET_PARAMS = new Set(["code", "state"]);
const AUTH_PATH = "/api/auth/";

/** The path segment that follows `reset-password/` is the reset token. */
const RESET_TOKEN_SEGMENT = /(\/reset-password\/)[^/?#]+/g;
const RESET_SEGMENT = "reset-password";

function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}

function isSecretParam(name: string, inAuthFlow: boolean): boolean {
  const lower = name.toLowerCase();
  return SECRET_PARAMS.has(lower) || (inAuthFlow && AUTH_ONLY_SECRET_PARAMS.has(lower));
}

/** Whether a header's value must not be logged. */
export function isSecretHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_HEADERS.has(lower) || SECRET_HEADER_SHAPE.test(lower);
}

/**
 * Removes credentials from a URL — relative or absolute — and leaves the rest
 * of it readable: the path, and every other parameter, are what make a log
 * line useful.
 */
export function scrubUrl(raw: string): string {
  const hashAt = raw.indexOf("#");
  const withoutHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : raw.slice(hashAt);
  const queryAt = withoutHash.indexOf("?");
  const path = queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt);
  const cleanPath = path.replace(RESET_TOKEN_SEGMENT, `$1${REDACTED}`);
  if (queryAt === -1) return `${cleanPath}${hash}`;

  const inAuthFlow = path.includes(AUTH_PATH);
  const cleanQuery = withoutHash
    .slice(queryAt + 1)
    .split("&")
    .map((pair) => {
      const equalsAt = pair.indexOf("=");
      if (equalsAt === -1) return pair;
      const name = pair.slice(0, equalsAt);
      return isSecretParam(decoded(name), inAuthFlow) ? `${name}=${REDACTED}` : pair;
    })
    .join("&");
  return `${cleanPath}?${cleanQuery}${hash}`;
}

/** A copy of `headers` that is safe to log. */
export function scrubHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (isSecretHeader(lower)) safe[name] = REDACTED;
    else if (URL_HEADERS.has(lower) && typeof value === "string") safe[name] = scrubUrl(value);
    else safe[name] = value;
  }
  return safe;
}

/** A copy of a parsed query string that is safe to log. */
function scrubQuery(query: Record<string, unknown>, inAuthFlow: boolean): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(query)) {
    safe[name] = isSecretParam(name, inAuthFlow) ? REDACTED : value;
  }
  return safe;
}

/** A copy of the route parameters that is safe to log. */
function scrubParams(params: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) {
    if (isSecretParam(name, false)) {
      safe[name] = REDACTED;
    } else if (Array.isArray(value)) {
      // A wildcard route (`/api/auth/{*any}`) hands over the path in pieces.
      safe[name] = value.map((segment, index) => (index > 0 && value[index - 1] === RESET_SEGMENT ? REDACTED : segment));
    } else {
      safe[name] = value;
    }
  }
  return safe;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The shape the request logger's serializer hands over. */
export interface LoggedRequest {
  id?: unknown;
  method?: unknown;
  url?: unknown;
  query?: unknown;
  params?: unknown;
  headers?: unknown;
  remoteAddress?: unknown;
  remotePort?: unknown;
}

/** The logged form of a request, with every credential in it replaced. */
export function scrubRequest(req: LoggedRequest): Record<string, unknown> {
  const url = typeof req.url === "string" ? req.url : undefined;
  const inAuthFlow = url?.includes(AUTH_PATH) ?? false;
  return {
    id: req.id,
    method: req.method,
    url: url === undefined ? req.url : scrubUrl(url),
    ...(isRecord(req.query) ? { query: scrubQuery(req.query, inAuthFlow) } : {}),
    ...(isRecord(req.params) ? { params: scrubParams(req.params) } : {}),
    headers: isRecord(req.headers) ? scrubHeaders(req.headers) : {},
    remoteAddress: req.remoteAddress,
    remotePort: req.remotePort,
  };
}

/** The logged form of a response, with every credential in it replaced. */
export function scrubResponse(res: { statusCode?: unknown; headers?: unknown }): Record<string, unknown> {
  return {
    statusCode: res.statusCode,
    headers: isRecord(res.headers) ? scrubHeaders(res.headers) : {},
  };
}

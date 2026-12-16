import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_HOST, API_ORIGIN, API_PORT, APP_HOST, APP_ORIGIN, APP_PORT } from "./split-host-hosts";

/**
 * A miniature of the deployed topology, for split-host-session.spec.ts:
 *
 *   https://app.staging.example.com:3443  → TLS front → the real production
 *                                            web build (127.0.0.1:3100)
 *   https://api.staging.example.com:4443  → a fake API with Better Auth's
 *                                            session cookie and endpoints
 *
 * The front plays the load balancer's part (TLS, forwarded headers) and logs
 * which cookie NAMES reach the web host. The fake API sets the session cookie
 * the way Better Auth does on staging — `__Secure-better-auth.session_token`,
 * host-only (no Domain), HttpOnly, Secure, SameSite=Lax — and, like the real
 * API's authenticate middleware, answers dashboard data only to a request that
 * carries it. The browser alone decides where that cookie goes, which is the
 * thing under test.
 */

export const SESSION_COOKIE = "__Secure-better-auth.session_token";
const WEB_UPSTREAM = { host: "127.0.0.1", port: 3100 };

/** Synthetic, and distinctive so a leak would be searchable. */
export const ACCOUNT = {
  email: "split-host-probe@example.test",
  password: "SyntheticTestPassword-DO-NOT-USE-5d02a9",
};

const USER = {
  id: "usr_split_host_000000",
  name: "Split Host Probe",
  email: ACCOUNT.email,
  emailVerified: true,
  image: null,
  twoFactorEnabled: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

export const ORG = {
  id: "01a24df4-14eb-77c6-950b-5911170fe5d1",
  name: "Split Host Org",
  slug: "split-host-org",
  logo: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

export interface ApiRequest {
  method: string;
  path: string;
  status: number;
  /** Carried a session cookie the fake API had issued and not revoked. */
  withSession: boolean;
}

export interface AppRequest {
  method: string;
  path: string;
  cookieNames: string[];
}

export interface ApiBehaviour {
  /** Send Set-Cookie on a successful sign-in (false: a browser that does not keep it). */
  setCookie: boolean;
  /**
   * ok: answer get-session normally.
   * unavailable: every get-session is a 503.
   * forget-after-first: the first get-session that finds the session answers,
   *   then the session is revoked — the sign-in page's check passes and the
   *   dashboard's fails.
   * fail-after-first: as above, but later get-sessions are 503s.
   */
  getSession: "ok" | "unavailable" | "forget-after-first" | "fail-after-first";
}

export interface SplitHost {
  api: { requests: ApiRequest[]; behaviour: ApiBehaviour };
  app: {
    requests: AppRequest[];
    /** Answer /dashboard with 307 → /sign-in, as the old cookie gate did on staging. */
    bounceDashboard: boolean;
  };
  reset(): void;
  close(): Promise<void>;
}

function makeCertificate(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "split-host-tls-"));
  try {
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-keyout", key, "-out", cert, "-days", "1",
        "-subj", "/CN=split-host-e2e",
        "-addext", `subjectAltName=DNS:${APP_HOST},DNS:${API_HOST}`,
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return cookies;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listen(server: https.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

function stop(server: https.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

const defaults = (): ApiBehaviour => ({ setCookie: true, getSession: "ok" });

export async function startSplitHost(): Promise<SplitHost> {
  const tls = makeCertificate();
  const sessions = new Set<string>();
  const sessionChecks = { answered: 0 };

  const env: SplitHost = {
    api: { requests: [], behaviour: defaults() },
    app: { requests: [], bounceDashboard: false },
    reset() {
      env.api.requests.length = 0;
      env.api.behaviour = defaults();
      env.app.requests.length = 0;
      env.app.bounceDashboard = false;
      sessions.clear();
      sessionChecks.answered = 0;
    },
    close: async () => {
      await Promise.all([stop(api), stop(app)]);
    },
  };

  // ── The app host: TLS in front of the real web build ─────────────────────
  const app = https.createServer(tls, (req, res) => {
    const path = req.url ?? "/";
    env.app.requests.push({
      method: req.method ?? "GET",
      path,
      cookieNames: [...parseCookies(req.headers.cookie).keys()],
    });

    if (env.app.bounceDashboard && path.startsWith("/dashboard")) {
      res.writeHead(307, { location: "/sign-in" });
      res.end();
      return;
    }

    const upstream = http.request(
      {
        ...WEB_UPSTREAM,
        method: req.method,
        path,
        headers: {
          ...req.headers,
          host: `${APP_HOST}:${APP_PORT}`,
          "x-forwarded-proto": "https",
          "x-forwarded-for": "127.0.0.1",
        },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  // ── The API host: Better Auth's session cookie and the endpoints the
  //    sign-in page and the dashboard use ──────────────────────────────────
  const api = https.createServer(tls, async (req, res) => {
    const url = new URL(req.url ?? "/", API_ORIGIN);
    const path = url.pathname;
    const method = req.method ?? "GET";
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    const withSession = token !== undefined && sessions.has(token);

    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      env.api.requests.push({ method, path, status, withSession });
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };

    // CORS as apps/api/src/middleware/security.ts configures it: the web
    // origin only, with credentials.
    if (req.headers.origin === APP_ORIGIN) {
      res.setHeader("access-control-allow-origin", APP_ORIGIN);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("vary", "Origin");
    }
    if (method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "GET,HEAD,PUT,PATCH,POST,DELETE");
      res.setHeader(
        "access-control-allow-headers",
        String(req.headers["access-control-request-headers"] ?? "content-type"),
      );
      res.setHeader("access-control-max-age", "600");
      env.api.requests.push({ method, path, status: 204, withSession });
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "POST" && path === "/api/auth/sign-in/email") {
      let body: { email?: string; password?: string } = {};
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        // Fall through to the rejection below.
      }
      if (body.email !== ACCOUNT.email || body.password !== ACCOUNT.password) {
        send(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
        return;
      }
      const issued = randomBytes(24).toString("base64url");
      sessions.add(issued);
      const headers: Record<string, string> = {};
      if (env.api.behaviour.setCookie) {
        // Exactly the attributes Better Auth uses on staging: no Domain, so
        // the cookie is host-only — api.* and nowhere else.
        headers["set-cookie"] =
          `${SESSION_COOKIE}=${issued}; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax`;
      }
      send(200, { redirect: false, token: issued, user: USER }, headers);
      return;
    }

    if (method === "GET" && path === "/api/auth/get-session") {
      const mode = env.api.behaviour.getSession;
      if (mode === "unavailable" || (mode === "fail-after-first" && sessionChecks.answered > 0)) {
        send(503, { message: "Service Unavailable" });
        return;
      }
      if (!withSession) {
        send(200, null); // Better Auth answers a missing session with null, not 401.
        return;
      }
      sessionChecks.answered += 1;
      send(200, {
        session: {
          id: "ses_split_host",
          userId: USER.id,
          expiresAt: "2099-01-01T00:00:00.000Z",
          activeOrganizationId: ORG.id,
        },
        user: USER,
      });
      if (mode === "forget-after-first" && token !== undefined) sessions.delete(token);
      return;
    }

    // Everything else needs the session, as on the real API.
    if (!withSession) {
      send(401, { code: "UNAUTHORIZED", message: "Unauthorized" });
      return;
    }
    if (path === "/api/auth/organization/list") return send(200, [ORG]);
    if (path.startsWith("/api/auth/")) return send(200, []);
    if (path === "/v1/me") {
      return send(200, {
        user: USER,
        activeOrganizationId: ORG.id,
        memberships: [
          { id: "mem_split_host", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z", organization: ORG },
        ],
      });
    }
    if (path === `/v1/organizations/${ORG.id}/overview`) {
      return send(200, {
        organization: ORG,
        role: "owner",
        stats: { members: 1, pendingInvitations: 0, auditEventsLast30d: 0, monitors: 0, openIncidents: 0 },
      });
    }
    if (path.startsWith("/v1/")) return send(200, { items: [], nextCursor: null });
    send(404, { message: "Not found" });
  });

  await Promise.all([listen(app, APP_PORT), listen(api, API_PORT)]);
  await assertSplitHostBuild();
  return env;
}

/**
 * The web build has the API origin and its own hostname baked in at build
 * time. Built without the split-host values (say, by a bare `next build`),
 * every test would fail confusingly — the app host treated as a customer's
 * custom domain, or requests sent to the wrong API — so check first and say so.
 */
async function assertSplitHostBuild(): Promise<void> {
  const csp = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      { ...WEB_UPSTREAM, path: "/sign-in", headers: { host: `${APP_HOST}:${APP_PORT}` } },
      (res) => {
        res.resume();
        resolve(String(res.headers["content-security-policy"] ?? ""));
      },
    );
    req.on("error", reject);
    req.end();
  });
  if (!csp.includes(API_ORIGIN)) {
    throw new Error(
      `The web build on ${WEB_UPSTREAM.host}:${WEB_UPSTREAM.port} was not built for the split-host ` +
        `spec: its CSP does not allow ${API_ORIGIN}. Build with NEXT_PUBLIC_API_URL=${API_ORIGIN} ` +
        `and NEXT_PUBLIC_APP_HOSTNAMES=${APP_HOST} (playwright.config.ts does this locally).`,
    );
  }
}

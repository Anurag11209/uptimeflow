import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { httpProbe } from "../src/index.js";
import type { ProbeContext } from "../src/index.js";
import { isCredentialHeader, redirectKeepsCredentials, withoutCredentialHeaders } from "../src/probes/http.js";
import { snap } from "./fixtures.js";

/**
 * Regression: when a monitored URL answered with a redirect, the probe
 * repeated the request at the new location with every header the monitor was
 * configured with — `Authorization`, API keys, cookies — whatever host the
 * redirect named.
 *
 * Those credentials were entered for one URL. Where it redirects is decided by
 * whoever answers it: an open redirect, a login bounce to an identity
 * provider, a lapsed domain. The probe now withholds credential headers from a
 * redirect that leaves the origin.
 *
 * Two local listeners stand for two origins: the same address on different
 * ports. (The monitoring test config allows loopback targets.)
 */

const ctx = (): ProbeContext => ({ signal: new AbortController().signal, now: new Date() });

interface Origin {
  url: string;
  /** Path → where to redirect (a string) or the status to answer with. Unlisted paths answer 200. */
  routes: Record<string, string | number>;
  /** Headers of every request received, in order, with the path requested. */
  seen: { path: string; headers: IncomingHttpHeaders }[];
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A listener that answers each path with a redirect or a status, as its `routes` say. */
async function origin(): Promise<Origin> {
  const self: Origin = { url: "", routes: {}, seen: [] };
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url ?? "/";
    self.seen.push({ path, headers: req.headers });
    const answer = self.routes[path];
    if (typeof answer === "string") res.writeHead(302, { location: answer }).end();
    else res.writeHead(answer ?? 200, { "content-type": "text/plain" }).end("ok");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return self;
}

/** The monitored origin, set up to redirect /health to another origin's /landing. */
async function redirectingPair(): Promise<{ monitored: Origin; elsewhere: Origin }> {
  const [monitored, elsewhere] = [await origin(), await origin()];
  monitored.routes["/health"] = `${elsewhere.url}/landing`;
  return { monitored, elsewhere };
}

const CREDENTIALS = {
  Authorization: "Bearer monitor-secret-token",
  "X-API-Key": "key_live_monitor_secret",
  Cookie: "session=monitor-session-secret",
  "X-Auth-Token": "tok_monitor_secret",
};
const ORDINARY = { Accept: "application/json", "X-Trace-Id": "probe-17" };
const requestHeaders = { ...CREDENTIALS, ...ORDINARY };

const SECRET_NAMES = ["authorization", "x-api-key", "cookie", "x-auth-token"];
const secretsIn = (headers: IncomingHttpHeaders) => SECRET_NAMES.filter((name) => headers[name] !== undefined);

const monitor = (url: string, over: Record<string, unknown> = {}) =>
  snap({ type: "HTTP", url, followRedirects: true, requestHeaders, ...over });

describe("a redirect to another origin", () => {
  it("is followed without the monitor's credentials", async () => {
    const { monitored, elsewhere } = await redirectingPair();

    const out = await httpProbe(monitor(`${monitored.url}/health`), ctx());

    expect(out).toMatchObject({ reachable: true, statusCode: 200 });
    // The monitored origin gets what its owner configured…
    expect(secretsIn(monitored.seen[0]!.headers)).toEqual(SECRET_NAMES);
    // …the host it redirected to does not.
    expect(elsewhere.seen).toHaveLength(1);
    expect(elsewhere.seen[0]!.path).toBe("/landing");
    expect(secretsIn(elsewhere.seen[0]!.headers)).toEqual([]);
    expect(JSON.stringify(elsewhere.seen[0]!.headers)).not.toMatch(/monitor[-_]secret|monitor-session/);
  });

  it("still carries the headers that are not credentials", async () => {
    const { monitored, elsewhere } = await redirectingPair();

    await httpProbe(monitor(`${monitored.url}/health`), ctx());

    expect(elsewhere.seen[0]!.headers).toMatchObject({
      accept: "application/json",
      "x-trace-id": "probe-17",
      "user-agent": "UptimeFlow/1.0",
    });
  });

  it("does not get the credentials back when a later hop returns to the first origin", async () => {
    // monitored/health → elsewhere/bounce → monitored/final
    const [monitored, elsewhere] = [await origin(), await origin()];
    monitored.routes["/health"] = `${elsewhere.url}/bounce`;
    elsewhere.routes["/bounce"] = `${monitored.url}/final`;

    const out = await httpProbe(monitor(`${monitored.url}/health`), ctx());

    expect(out).toMatchObject({ reachable: true, statusCode: 200 });
    expect(monitored.seen.map((request) => request.path)).toEqual(["/health", "/final"]);
    expect(secretsIn(monitored.seen[0]!.headers)).toEqual(SECRET_NAMES);
    expect(secretsIn(elsewhere.seen[0]!.headers)).toEqual([]);
    // The chain has been through a third party: the last hop goes without.
    expect(secretsIn(monitored.seen[1]!.headers)).toEqual([]);
  });

  it("reports the final response of the chain, whatever its status", async () => {
    const { monitored, elsewhere } = await redirectingPair();
    elsewhere.routes["/landing"] = 401;

    const out = await httpProbe(monitor(`${monitored.url}/health`), ctx());

    expect(out).toMatchObject({ reachable: true, statusCode: 401 });
  });
});

describe("a redirect within the same origin", () => {
  it("keeps the monitor's credentials", async () => {
    const monitored = await origin();
    // One relative redirect, one absolute to the same origin.
    monitored.routes["/health"] = "/v2/health";
    monitored.routes["/v2/health"] = `${monitored.url}/v3/health`;

    const out = await httpProbe(monitor(`${monitored.url}/health`), ctx());

    expect(out).toMatchObject({ reachable: true, statusCode: 200 });
    expect(monitored.seen.map((request) => request.path)).toEqual(["/health", "/v2/health", "/v3/health"]);
    for (const request of monitored.seen) expect(secretsIn(request.headers)).toEqual(SECRET_NAMES);
  });
});

describe("a monitor that does not follow redirects", () => {
  it("makes one request, with its credentials, and reports the redirect", async () => {
    const { monitored, elsewhere } = await redirectingPair();

    const out = await httpProbe(monitor(`${monitored.url}/health`, { followRedirects: false }), ctx());

    expect(out).toMatchObject({ reachable: true, statusCode: 302 });
    expect(secretsIn(monitored.seen[0]!.headers)).toEqual(SECRET_NAMES);
    expect(elsewhere.seen).toEqual([]);
  });
});

describe("redirectKeepsCredentials", () => {
  const keeps = (from: string, to: string) => redirectKeepsCredentials(new URL(from), new URL(to));

  it("keeps them within one scheme, host and port", () => {
    expect(keeps("https://api.example.com/a", "https://api.example.com/b?x=1")).toBe(true);
    expect(keeps("https://api.example.com/a", "https://api.example.com:443/b")).toBe(true);
    expect(keeps("http://api.example.com:8080/a", "http://api.example.com:8080/b")).toBe(true);
  });

  it("keeps them across the ordinary upgrade from http to https on the same host", () => {
    expect(keeps("http://api.example.com/a", "https://api.example.com/a")).toBe(true);
  });

  it("withholds them from another host, another port, or a downgrade", () => {
    expect(keeps("https://api.example.com/a", "https://evil.example/a")).toBe(false);
    expect(keeps("https://api.example.com/a", "https://api.example.com.evil.example/a")).toBe(false);
    expect(keeps("https://api.example.com/a", "https://sub.api.example.com/a")).toBe(false);
    expect(keeps("https://api.example.com/a", "https://example.com/a")).toBe(false);
    expect(keeps("https://api.example.com/a", "https://api.example.com:8443/a")).toBe(false);
    expect(keeps("https://api.example.com/a", "http://api.example.com/a")).toBe(false);
    expect(keeps("http://api.example.com:8080/a", "https://api.example.com/a")).toBe(false);
    expect(keeps("http://api.example.com/a", "https://api.example.com:8443/a")).toBe(false);
  });
});

describe("credential headers", () => {
  it.each([
    "Authorization",
    "Proxy-Authorization",
    "Cookie",
    "X-API-Key",
    "apikey",
    "X-Auth-Token",
    "Private-Token",
    "X-Vault-Token",
    "Ocp-Apim-Subscription-Key",
    "X-Amz-Security-Token",
    "X-Hub-Signature-256",
    "X-Session-Id",
    "X-Client-Secret",
    "X-Password",
  ])("%s is one", (name) => {
    expect(isCredentialHeader(name)).toBe(true);
  });

  it.each(["Accept", "Content-Type", "User-Agent", "X-Trace-Id", "X-Request-Id", "Accept-Language", "If-None-Match"])(
    "%s is not",
    (name) => {
      expect(isCredentialHeader(name)).toBe(false);
    },
  );

  it("are removed without touching the rest or the original object", () => {
    const original = { ...requestHeaders };

    expect(withoutCredentialHeaders(requestHeaders)).toEqual(ORDINARY);
    expect(requestHeaders).toEqual(original);
  });
});

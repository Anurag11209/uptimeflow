import { describe, expect, it } from "vitest";
import { hostname, isAppHost, isCustomHostCandidate, isIpLiteralHost, parseAppHosts } from "../lib/custom-host";

describe("parseAppHosts", () => {
  it("always includes localhost + 127.0.0.1 and merges configured hosts", () => {
    expect(parseAppHosts("uptimeflow.app, www.uptimeflow.app")).toEqual([
      "localhost",
      "127.0.0.1",
      "uptimeflow.app",
      "www.uptimeflow.app",
    ]);
    expect(parseAppHosts(undefined)).toEqual(["localhost", "127.0.0.1"]);
  });
});

describe("hostname / isAppHost", () => {
  const appHosts = parseAppHosts("uptimeflow.app");
  it("strips port + lowercases", () => {
    expect(hostname("Status.Acme.com:443")).toBe("status.acme.com");
  });
  it("recognizes app hosts vs custom domains", () => {
    expect(isAppHost("uptimeflow.app", appHosts)).toBe(true);
    expect(isAppHost("localhost:3000", appHosts)).toBe(true);
    expect(isAppHost("status.acme.com", appHosts)).toBe(false);
  });
});

describe("isCustomHostCandidate", () => {
  const appHosts = parseAppHosts("uptimeflow.app");

  it("is true for a custom host on a normal path", () => {
    expect(isCustomHostCandidate("status.acme.com", "/", appHosts)).toBe(true);
  });

  it("is false for the app's own hosts (dashboard guard path untouched)", () => {
    expect(isCustomHostCandidate("uptimeflow.app", "/dashboard/billing", appHosts)).toBe(false);
    expect(isCustomHostCandidate("localhost:3000", "/", appHosts)).toBe(false);
  });

  it("does not re-rewrite status pages, assets, the API, or _next", () => {
    expect(isCustomHostCandidate("status.acme.com", "/status/acme", appHosts)).toBe(false);
    expect(isCustomHostCandidate("status.acme.com", "/_next/data", appHosts)).toBe(false);
    expect(isCustomHostCandidate("status.acme.com", "/api/x", appHosts)).toBe(false);
    expect(isCustomHostCandidate("status.acme.com", "/favicon.ico", appHosts)).toBe(false);
  });

  it("is false when there is no host header", () => {
    expect(isCustomHostCandidate("", "/", appHosts)).toBe(false);
  });

  // ALB target-group health checks send the target's private IP as the Host.
  // Treating that as a custom domain returned 404 and failed every check.
  it("is false for IP-literal hosts such as load-balancer health checks", () => {
    expect(isCustomHostCandidate("10.0.2.139:3000", "/", appHosts)).toBe(false);
    expect(isCustomHostCandidate("10.0.3.195", "/", appHosts)).toBe(false);
    expect(isCustomHostCandidate("[fd00::1]:3000", "/", appHosts)).toBe(false);
    expect(isCustomHostCandidate("[::1]", "/", appHosts)).toBe(false);
  });

  it("still treats hostnames that only look numeric as custom domains", () => {
    expect(isCustomHostCandidate("10.0.2.139.nip.io", "/", appHosts)).toBe(true);
    expect(isCustomHostCandidate("1.2.3.4.status.acme.com", "/", appHosts)).toBe(true);
  });

  it("matches the configured staging app host", () => {
    const staging = parseAppHosts("app.staging.uptimeflow.in");
    expect(isCustomHostCandidate("app.staging.uptimeflow.in", "/", staging)).toBe(false);
    expect(isCustomHostCandidate("App.Staging.Uptimeflow.in:443", "/dashboard", staging)).toBe(false);
  });
});

describe("isIpLiteralHost", () => {
  it("accepts IPv4 and bracketed IPv6, with or without a port", () => {
    expect(isIpLiteralHost("10.0.2.139")).toBe(true);
    expect(isIpLiteralHost("10.0.2.139:3000")).toBe(true);
    expect(isIpLiteralHost("[fd00::1]")).toBe(true);
    expect(isIpLiteralHost("[fd00::1]:3000")).toBe(true);
  });

  it("rejects hostnames", () => {
    expect(isIpLiteralHost("status.acme.com")).toBe(false);
    expect(isIpLiteralHost("10.0.2.139.nip.io")).toBe(false);
    expect(isIpLiteralHost("localhost:3000")).toBe(false);
    expect(isIpLiteralHost("")).toBe(false);
  });
});

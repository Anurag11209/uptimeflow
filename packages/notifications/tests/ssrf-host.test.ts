import { describe, expect, it } from "vitest";
import { isBlockedIp, isBlockedIpv6, SsrfError, validateHost, validateUrl } from "../src/index.js";

// The package's vitest config allows private networks so transport tests can
// reach loopback fixtures; these tests assert blocking, so they opt back in.
const strict = { allowPrivate: false };

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof SsrfError ? err.code : `unexpected:${String(err)}`;
  }
}

describe("validateHost (raw-socket hosts)", () => {
  // Node never calls a custom `lookup` for an IP-literal host, so these are the
  // values `createSecureLookup` cannot see and this check has to catch.
  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.5",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "169.254.170.2", // ECS task metadata / credentials
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "fe80::1",
    "fe80::1%lo0",
    "fd00::1",
    "[::1]",
    " 127.0.0.1 ",
  ])("blocks the IP literal %j", (host) => {
    expect(codeOf(() => validateHost(host, strict))).toBe("ssrf_blocked");
  });

  it.each(["localhost", "LOCALHOST", "localhost.", "app.localhost", "metadata.google.internal"])(
    "blocks the hostname %j",
    (host) => {
      expect(codeOf(() => validateHost(host, strict))).toBe("ssrf_blocked_host");
    },
  );

  it("rejects an empty host", () => {
    expect(codeOf(() => validateHost("", strict))).toBe("ssrf_invalid_host");
    expect(codeOf(() => validateHost("   ", strict))).toBe("ssrf_invalid_host");
  });

  it("allows public literals and ordinary names, returning the normalized host", () => {
    expect(validateHost("1.1.1.1", strict)).toBe("1.1.1.1");
    expect(validateHost("2606:4700:4700::1111", strict)).toBe("2606:4700:4700::1111");
    expect(validateHost("[2606:4700:4700::1111]", strict)).toBe("2606:4700:4700::1111");
    expect(validateHost("Example.COM.", strict)).toBe("example.com");
  });

  it("leaves names to the connect-time lookup rather than guessing", () => {
    // Not literals, so they resolve through createSecureLookup, which validates
    // the address the name actually resolves to.
    expect(validateHost("db.internal", strict)).toBe("db.internal");
    expect(validateHost("2130706433", strict)).toBe("2130706433");
  });

  it("permits private hosts only when explicitly allowed", () => {
    expect(validateHost("127.0.0.1", { allowPrivate: true })).toBe("127.0.0.1");
    expect(validateHost("localhost", { allowPrivate: true })).toBe("localhost");
  });

  it("agrees with validateUrl on the same host", () => {
    for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "localhost"]) {
      expect(codeOf(() => validateHost(host, strict))).toBe(
        codeOf(() => validateUrl(`https://${host}/`, strict)),
      );
    }
  });
});

describe("isBlockedIpv6 — addresses that embed or tunnel to IPv4", () => {
  it.each([
    ["64:ff9b::7f00:1", "NAT64 → 127.0.0.1"],
    ["64:ff9b::a9fe:a9fe", "NAT64 → 169.254.169.254"],
    ["64:ff9b::10.0.0.5", "NAT64 → 10.0.0.5"],
    ["64:ff9b:1::1", "NAT64 local-use prefix"],
    ["2002:7f00:1::", "6to4 → 127.0.0.1"],
    ["2002:a00:5::1", "6to4 → 10.0.0.5"],
    ["2002:a9fe:a9fe::", "6to4 → 169.254.169.254"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo"],
    ["::ffff:0:7f00:1", "IPv4-translated → 127.0.0.1"],
    ["fec0::1", "site-local"],
    ["2001:db8::1", "documentation"],
    ["100::1", "discard-only"],
  ])("blocks %s (%s)", (address) => {
    expect(isBlockedIpv6(address)).toBe(true);
    expect(isBlockedIp(address)).toBe(true);
  });

  it.each([
    ["2606:4700:4700::1111", "public"],
    ["2001:4860:4860::8888", "public, shares 2001::/16 with Teredo"],
    ["64:ff9b::808:808", "NAT64 → 8.8.8.8"],
    ["2002:808:808::1", "6to4 → 8.8.8.8"],
  ])("still allows %s (%s)", (address) => {
    expect(isBlockedIpv6(address)).toBe(false);
  });
});

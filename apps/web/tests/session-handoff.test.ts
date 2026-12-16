import { describe, expect, it } from "vitest";
import {
  HANDOFF_TTL_MS,
  clearDashboardHandoff,
  markDashboardHandoff,
  noticeOnArrival,
  parseSignInReason,
  reasonForMissingSession,
  signInPath,
  takeDashboardHandoff,
} from "@/lib/session-handoff";

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    size: () => items.size,
  };
}

describe("sign-in reasons", () => {
  it("round-trips through the URL the dashboard redirects to", () => {
    for (const reason of ["signed-out", "session-unavailable"] as const) {
      const url = new URL(signInPath(reason), "https://app.example.com");
      expect(url.pathname).toBe("/sign-in");
      expect(parseSignInReason(url.searchParams.get("reason"))).toBe(reason);
    }
  });

  it("ignores anything it did not write", () => {
    expect(parseSignInReason(null)).toBeNull();
    expect(parseSignInReason("")).toBeNull();
    expect(parseSignInReason("<script>")).toBeNull();
    expect(parseSignInReason("SIGNED-OUT")).toBeNull();
  });
});

describe("reasonForMissingSession", () => {
  it("treats no error, and a 401, as an ordinary signed-out visitor", () => {
    expect(reasonForMissingSession(null)).toBe("signed-out");
    expect(reasonForMissingSession(undefined)).toBe("signed-out");
    expect(reasonForMissingSession({ status: 401, statusText: "Unauthorized" })).toBe("signed-out");
  });

  it("treats a server error or a request that never completed as unavailable", () => {
    expect(reasonForMissingSession({ status: 503, statusText: "Service Unavailable" })).toBe(
      "session-unavailable",
    );
    expect(reasonForMissingSession(new TypeError("Failed to fetch"))).toBe("session-unavailable");
  });
});

describe("noticeOnArrival", () => {
  it("shows nothing on a plain visit", () => {
    expect(noticeOnArrival(null, false)).toBeNull();
  });

  it("explains a bounce straight after signing in, even with no reason given", () => {
    expect(noticeOnArrival(null, true)).toBe("session-not-kept");
    expect(noticeOnArrival("signed-out", true)).toBe("session-not-kept");
  });

  it("says the session could not be checked whenever that was the reason", () => {
    expect(noticeOnArrival("session-unavailable", false)).toBe("session-unavailable");
    expect(noticeOnArrival("session-unavailable", true)).toBe("session-unavailable");
  });

  it("asks a signed-out visitor to sign in", () => {
    expect(noticeOnArrival("signed-out", false)).toBe("signed-out");
  });
});

describe("dashboard handoff marker", () => {
  it("is found once, then gone", () => {
    const storage = memoryStorage();
    markDashboardHandoff(storage, 1_000);
    expect(takeDashboardHandoff(storage, 2_000)).toBe(true);
    expect(takeDashboardHandoff(storage, 2_001)).toBe(false);
    expect(storage.size()).toBe(0);
  });

  it("expires, and is still removed when it has", () => {
    const storage = memoryStorage();
    markDashboardHandoff(storage, 1_000);
    expect(takeDashboardHandoff(storage, 1_000 + HANDOFF_TTL_MS + 1)).toBe(false);
    expect(storage.size()).toBe(0);
  });

  it("rejects a marker from the future or one it cannot read", () => {
    const storage = memoryStorage();
    markDashboardHandoff(storage, 5_000);
    expect(takeDashboardHandoff(storage, 4_000)).toBe(false);
    storage.setItem("uptimeflow:dashboard-handoff", "not-a-time");
    expect(takeDashboardHandoff(storage, 4_000)).toBe(false);
  });

  it("is cleared by the dashboard once the session loads", () => {
    const storage = memoryStorage();
    markDashboardHandoff(storage, 1_000);
    clearDashboardHandoff(storage);
    expect(takeDashboardHandoff(storage, 1_001)).toBe(false);
  });

  it("never throws when storage is missing or refuses", () => {
    const refusing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => markDashboardHandoff(refusing)).not.toThrow();
    expect(takeDashboardHandoff(refusing)).toBe(false);
    expect(() => clearDashboardHandoff(refusing)).not.toThrow();
    expect(() => markDashboardHandoff(null)).not.toThrow();
    expect(takeDashboardHandoff(null)).toBe(false);
  });
});

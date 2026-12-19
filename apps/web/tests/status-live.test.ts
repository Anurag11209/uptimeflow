import { describe, expect, it } from "vitest";
import {
  LIVE_POLL_MAX_MS,
  LIVE_POLL_MS,
  RETRY_AFTER_MAX_MS,
  liveVersion,
  nextPollDelay,
  parseRetryAfter,
  statusVersion,
} from "../lib/status-live";

/**
 * The timing rules an open public status page follows (live-refresh.tsx).
 * Budget: API cache 2 s + web cache 1 s + poll ≤ 8.8 s ≈ 12 s worst case,
 * inside the 15 s target from a committed change to an open page.
 */
describe("nextPollDelay", () => {
  it("polls every 8 s with ±10% jitter", () => {
    expect(LIVE_POLL_MS).toBe(8_000);
    expect(nextPollDelay({ random: () => 0 })).toBe(7_200);
    expect(nextPollDelay({ random: () => 0.5 })).toBe(8_000);
    expect(nextPollDelay({ random: () => 1 })).toBe(8_800);
  });

  it("keeps the worst case within the 15 s budget (2 s API + 1 s web cache)", () => {
    expect(2_000 + 1_000 + nextPollDelay({ random: () => 1 })).toBeLessThanOrEqual(12_000);
  });

  it("backs off on consecutive failures up to about a minute", () => {
    const mid = (failures: number) => nextPollDelay({ failures, random: () => 0.5 });
    expect([1, 2, 3].map(mid)).toEqual([16_000, 32_000, LIVE_POLL_MAX_MS]);
    expect(mid(30)).toBe(LIVE_POLL_MAX_MS);
  });

  it("never polls sooner than Retry-After, but caps it", () => {
    expect(nextPollDelay({ retryAfterMs: 30_000, random: () => 0.5 })).toBe(30_000);
    expect(nextPollDelay({ retryAfterMs: 1_000, random: () => 0.5 })).toBe(8_000);
    expect(nextPollDelay({ retryAfterMs: 86_400_000, random: () => 0.5 })).toBe(RETRY_AFTER_MAX_MS);
    expect(nextPollDelay({ retryAfterMs: -5, random: () => 0.5 })).toBe(8_000);
  });
});

describe("parseRetryAfter", () => {
  it("reads delta-seconds and HTTP dates", () => {
    expect(parseRetryAfter("15")).toBe(15_000);
    const now = Date.parse("2026-12-17T10:00:00Z");
    expect(parseRetryAfter("Thu, 17 Dec 2026 10:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Thu, 17 Dec 2026 09:00:00 GMT", now)).toBe(0);
  });

  it("ignores absent or malformed values", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter("-3")).toBeNull();
  });
});

describe("statusVersion / liveVersion", () => {
  const page = {
    name: "Acme",
    overallStatus: "OPERATIONAL",
    components: [{ id: "c1", name: "Checkout API", status: "OPERATIONAL" }],
    activeIncidents: [],
  };

  it("is stable for the same data, so an unchanged page is never refreshed", () => {
    expect(statusVersion(structuredClone(page))).toBe(statusVersion(page));
    expect(liveVersion(page, { items: [] })).toBe(liveVersion(structuredClone(page), { items: [] }));
  });

  it("changes on an outage, a notice and its resolution", () => {
    const outage = {
      ...page,
      overallStatus: "MAJOR_OUTAGE",
      components: [{ ...page.components[0], status: "MAJOR_OUTAGE" }],
    };
    const notice = { id: "n1", title: "Service disruption: Checkout API", status: "INVESTIGATING", updates: [] };
    const versions = new Set([
      liveVersion(page, { items: [] }),
      liveVersion(outage, { items: [] }),
      liveVersion({ ...outage, activeIncidents: [notice] }, { items: [notice] }),
      liveVersion(page, { items: [{ ...notice, status: "RESOLVED" }] }),
    ]);
    expect(versions.size).toBe(4);
  });

  it("treats a failed notices read as different, so the next good check refreshes", () => {
    expect(liveVersion(page, null)).not.toBe(liveVersion(page, { items: [] }));
  });
});

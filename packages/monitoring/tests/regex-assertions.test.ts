import { describe, expect, it } from "vitest";
import {
  applyComparator,
  evaluateValidations,
  REGEX_BUDGET_MS,
  REGEX_TIMEOUT_MS,
  testRegexBounded,
} from "../src/assertions.js";
import type { AssertionDef, ProbeSignal } from "../src/index.js";
import { snap } from "./fixtures.js";

/**
 * Regression: a MATCHES_REGEX assertion ran `new RegExp(pattern).test(value)`
 * with no time limit. Both sides come from the monitor's owner — the pattern
 * directly, the value from a response they can serve — and a backtracking
 * pattern such as `(a+)+$` takes exponential time. The worker evaluates
 * assertions on its only thread, so one such monitor stopped every tenant's
 * checks and alert delivery for as long as the match ran.
 *
 * The inputs below are sized so that an unbounded match takes several seconds
 * (not hours): if the deadline ever stops working these tests fail slowly,
 * rather than hanging the run.
 */

/** Pattern and input pairs with catastrophic backtracking (5–15 s unbounded). */
const CATASTROPHIC: [pattern: string, input: string][] = [
  ["(a+)+$", `${"a".repeat(30)}!`],
  ["^(a|aa)+$", `${"a".repeat(40)}!`],
  ["^(\\w+\\s?)*$", `${"a".repeat(30)}!`],
  ["(x+x+)+y", "x".repeat(30)],
];

const elapsed = <T>(fn: () => T): [T, number] => {
  const started = performance.now();
  const value = fn();
  return [value, performance.now() - started];
};

const body = (text: string): ProbeSignal => ({ reachable: true, responseMs: 10, statusCode: 200, body: text });
const regexOnBody = (expected: string): AssertionDef => ({
  source: "BODY_TEXT",
  comparator: "MATCHES_REGEX",
  expected,
});

describe("testRegexBounded", () => {
  it.each(CATASTROPHIC)("stops %s at the deadline", (pattern, input) => {
    const [outcome, ms] = elapsed(() => testRegexBounded(pattern, input));

    expect(outcome).toBe("timeout");
    // The deadline, plus generous room for a slow machine — far below the
    // several seconds the match takes when nothing stops it.
    expect(ms).toBeLessThan(REGEX_TIMEOUT_MS + 1500);
  });

  it("honours a shorter deadline", () => {
    const [outcome, ms] = elapsed(() => testRegexBounded(...CATASTROPHIC[0]!, 20));

    expect(outcome).toBe("timeout");
    expect(ms).toBeLessThan(1000);
  });

  it("returns timeout without running when no time is left", () => {
    expect(testRegexBounded("a", "a", 0)).toBe("timeout");
    expect(testRegexBounded("a", "a", -5)).toBe("timeout");
  });

  it("answers ordinary patterns normally", () => {
    expect(testRegexBounded("^abc", "abc123")).toBe("match");
    expect(testRegexBounded("^abc", "xabc")).toBe("no_match");
    expect(testRegexBounded('"status":\\s*"ok"', '{"status": "ok"}')).toBe("match");
    expect(testRegexBounded("(?<=v)\\d+\\.\\d+", "v12.5")).toBe("match");
    expect(testRegexBounded("(", "anything")).toBe("invalid");
  });

  it("handles a megabyte body well inside the deadline", () => {
    const big = `${"x".repeat(1_000_000)}needle`;

    const [outcome, ms] = elapsed(() => testRegexBounded("needle$", big));

    expect(outcome).toBe("match");
    expect(ms).toBeLessThan(REGEX_TIMEOUT_MS);
  });

  it("keeps working after a pattern has timed out", () => {
    expect(testRegexBounded(...CATASTROPHIC[0]!, 20)).toBe("timeout");

    expect(testRegexBounded("^ok$", "ok")).toBe("match");
    expect(testRegexBounded("^ok$", "not ok")).toBe("no_match");
  });

  it("treats the pattern as a pattern, never as code", () => {
    // Not a valid pattern, and not executed either.
    expect(testRegexBounded('x"); globalThis.pwned = true; ("', "anything")).toBe("invalid");
    // A valid pattern that happens to read like code is only ever matched.
    expect(testRegexBounded("globalThis\\.pwned = true", "anything")).toBe("no_match");
    expect(testRegexBounded("process|require|constructor", "constructor")).toBe("match");
    expect((globalThis as { pwned?: boolean }).pwned).toBeUndefined();
  });
});

describe("applyComparator MATCHES_REGEX", () => {
  it("does not hold, and returns promptly, for a catastrophic pattern", () => {
    const [pattern, input] = CATASTROPHIC[0]!;

    const [holds, ms] = elapsed(() => applyComparator(input, "MATCHES_REGEX", pattern));

    expect(holds).toBe(false);
    expect(ms).toBeLessThan(REGEX_TIMEOUT_MS + 1500);
  });

  it("still matches, rejects and tolerates invalid patterns as before", () => {
    expect(applyComparator("abc123", "MATCHES_REGEX", "^abc")).toBe(true);
    expect(applyComparator("abc123", "MATCHES_REGEX", "^xyz")).toBe(false);
    expect(applyComparator("x", "MATCHES_REGEX", "(")).toBe(false);
    expect(applyComparator(undefined, "MATCHES_REGEX", ".*")).toBe(false);
    expect(applyComparator(200, "MATCHES_REGEX", "^2\\d\\d$")).toBe(true);
  });
});

describe("a check whose assertions use catastrophic patterns", () => {
  it("fails the assertion with an explanation instead of stalling the worker", () => {
    const [pattern, input] = CATASTROPHIC[0]!;
    const monitor = snap({ expectedStatus: null, assertions: [regexOnBody(pattern)] });

    const [violations, ms] = elapsed(() => evaluateValidations(monitor, body(input)));

    expect(ms).toBeLessThan(REGEX_TIMEOUT_MS + 1500);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ ok: false, severity: "error", code: "assert_body_text" });
    expect(violations[0]!.message).toMatch(/took too long/);
  });

  it("spends one shared budget, however many assertions there are", () => {
    // Eight of them: at the per-pattern deadline alone that is 8 × 250 ms.
    // Three shapes that are all catastrophic on the one body below.
    const patterns = ["(a+)+$", "^(\\w+\\s?)*$", "(x+x+)+y"];
    const assertions = Array.from({ length: 8 }, (_, i) => regexOnBody(patterns[i % 3]!));
    const input = `${"a".repeat(30)}!${"x".repeat(30)}`;
    const monitor = snap({ expectedStatus: null, assertions });

    const [violations, ms] = elapsed(() => evaluateValidations(monitor, body(input)));

    expect(violations).toHaveLength(8);
    expect(violations.every((v) => /took too long/.test(v.message))).toBe(true);
    expect(ms).toBeLessThan(REGEX_BUDGET_MS + 1000);
    expect(REGEX_BUDGET_MS + 1000).toBeLessThan(8 * REGEX_TIMEOUT_MS);
  });

  it("does not let one monitor's slow pattern affect the next check", () => {
    const [pattern, input] = CATASTROPHIC[0]!;
    evaluateValidations(snap({ expectedStatus: null, assertions: [regexOnBody(pattern)] }), body(input));

    // A different monitor, evaluated straight afterwards, has its own budget.
    const healthy = snap({ expectedStatus: null, assertions: [regexOnBody('"status":"ok"')] });

    expect(evaluateValidations(healthy, body('{"status":"ok"}'))).toEqual([]);
  });
});

describe("ordinary regular-expression assertions", () => {
  it("pass and fail exactly as before", () => {
    const monitor = snap({
      expectedStatus: null,
      assertions: [
        regexOnBody('"status":\\s*"ok"'),
        { source: "HEADER", comparator: "MATCHES_REGEX", property: "content-type", expected: "^application/json" },
        { source: "STATUS_CODE", comparator: "MATCHES_REGEX", expected: "^2\\d\\d$" },
      ],
    });
    const signal: ProbeSignal = {
      reachable: true,
      responseMs: 10,
      statusCode: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: '{"status": "ok"}',
    };

    expect(evaluateValidations(monitor, signal)).toEqual([]);

    const failing = evaluateValidations(monitor, { ...signal, body: '{"status": "down"}' });
    expect(failing).toHaveLength(1);
    expect(failing[0]!.message).toMatch(/^Assertion failed: BODY_TEXT MATCHES_REGEX/);
  });

  it("reports an invalid pattern and a missing value as ordinary failures", () => {
    const invalid = evaluateValidations(snap({ expectedStatus: null, assertions: [regexOnBody("(")] }), body("x"));
    const missing = evaluateValidations(snap({ expectedStatus: null, assertions: [regexOnBody(".*")] }), body(""));

    expect(invalid[0]!.message).toMatch(/^Assertion failed/);
    expect(missing[0]!.message).toMatch(/^Assertion failed/);
  });
});

describe("failure messages", () => {
  it("quote a short preview of the value, not a megabyte of response body", () => {
    const monitor = snap({
      expectedStatus: null,
      assertions: [{ source: "BODY_TEXT", comparator: "CONTAINS", expected: "healthy" }],
    });

    const [violation] = evaluateValidations(monitor, body("y".repeat(1_000_000)));

    expect(violation!.message.length).toBeLessThan(400);
    expect(violation!.message).toContain("yyyy");
    expect(violation!.message).toContain("…");
  });

  it("quote a short value in full", () => {
    const monitor = snap({
      expectedStatus: null,
      assertions: [{ source: "STATUS_CODE", comparator: "EQUALS", expected: "200" }],
    });

    const [violation] = evaluateValidations(monitor, { reachable: true, responseMs: 5, statusCode: 503 });

    expect(violation!.message).toBe("Assertion failed: STATUS_CODE EQUALS 200 (actual: 503).");
  });
});

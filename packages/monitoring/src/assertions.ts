import { createContext, Script } from "node:vm";
import type { AssertionComparator } from "@backend-uptime/db";
import type { AssertionDef, MonitorSnapshot, ProbeSignal, ValidationResult } from "./types.js";

/** Default cert-expiry warning window when no explicit assertion is set. */
export const DEFAULT_SSL_WARN_DAYS = 14;

/** Default registration-expiry warning window when no explicit assertion is set. */
export const DEFAULT_DOMAIN_WARN_DAYS = 30;

/**
 * Longest one regular-expression assertion may run. Generous on purpose: an
 * ordinary pattern over a 1 MB body takes a few milliseconds, and the limit
 * has to stay clear of scheduling pauses on a CPU-throttled container, or a
 * healthy monitor would be reported down.
 */
export const REGEX_TIMEOUT_MS = 250;

/** Longest all the regular-expression assertions of one check may run in total. */
export const REGEX_BUDGET_MS = 500;

/** Longest `actual` value quoted in a failure message. */
const ACTUAL_PREVIEW_CHARS = 200;

export type RegexOutcome = "match" | "no_match" | "invalid" | "timeout";

// One context and one compiled script, reused for every evaluation. Nothing a
// tenant supplies is ever run as code: the script is the constant below, and
// the pattern only ever becomes a RegExp.
const regexSandbox = createContext(Object.create(null)) as { re?: RegExp; input?: string };
const regexScript = new Script("re.test(input)");

/**
 * Tests a tenant-supplied pattern against a tenant-influenced string, with a
 * deadline.
 *
 * JavaScript regular expressions backtrack, and a pattern such as `(a+)+$`
 * takes time exponential in the input. Patterns and the response bodies they
 * run against both come from the monitor's owner, and evaluation happens on
 * the worker's only thread — the one that also runs every other tenant's
 * checks and delivers their alerts. Without a deadline a single assertion
 * stops all of it, for as long as the match takes.
 *
 * `vm`'s timeout is what makes the deadline real: it interrupts the regular
 * expression engine itself, which a timer on the same thread cannot do.
 */
export function testRegexBounded(
  pattern: string,
  input: string,
  timeoutMs: number = REGEX_TIMEOUT_MS,
): RegexOutcome {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return "invalid";
  }
  if (timeoutMs < 1) return "timeout";

  regexSandbox.re = re;
  regexSandbox.input = input;
  try {
    return regexScript.runInContext(regexSandbox, { timeout: Math.floor(timeoutMs) }) ? "match" : "no_match";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return "timeout";
    // The engine gave up for another reason (e.g. it ran out of stack on a
    // deeply nested pattern). Either way the pattern did not match.
    return "no_match";
  } finally {
    regexSandbox.re = undefined;
    regexSandbox.input = undefined;
  }
}

/** Shortens a value for a failure message; a response body can be a megabyte. */
function preview(actual: string | number | undefined | null): string {
  if (actual === undefined || actual === null) return "n/a";
  const text = String(actual);
  return text.length > ACTUAL_PREVIEW_CHARS ? `${text.slice(0, ACTUAL_PREVIEW_CHARS)}…` : text;
}

/**
 * Apply one comparator. Returns whether the assertion HOLDS (true = passing).
 * Numeric comparators coerce both sides; the rest operate on strings.
 */
export function applyComparator(
  actual: string | number | undefined | null,
  comparator: AssertionComparator,
  expected: string,
): boolean {
  const exists = actual !== undefined && actual !== null && actual !== "";

  switch (comparator) {
    case "EXISTS":
      return exists;
    case "EQUALS":
      return exists && String(actual) === expected;
    case "NOT_EQUALS":
      return String(actual) !== expected;
    case "CONTAINS":
      return exists && String(actual).includes(expected);
    case "NOT_CONTAINS":
      return !String(actual ?? "").includes(expected);
    case "GREATER_THAN":
      return exists && Number(actual) > Number(expected);
    case "LESS_THAN":
      return exists && Number(actual) < Number(expected);
    case "MATCHES_REGEX":
      // Bounded: an invalid pattern, or one that runs past the deadline, does
      // not hold.
      return exists && testRegexBounded(expected, String(actual)) === "match";
    default:
      return false;
  }
}

/** Minimal dot/index path getter for BODY_JSON assertions (e.g. "data.items.0.id"). */
function readJsonPath(body: string | undefined, path: string): string | number | undefined {
  if (!body) return undefined;
  let node: unknown;
  try {
    node = JSON.parse(body);
  } catch {
    return undefined;
  }
  for (const segment of path.split(".")) {
    if (node == null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === "string" || typeof node === "number" ? node : node == null ? undefined : JSON.stringify(node);
}

/** The observed value a custom assertion compares against. */
function resolveActual(def: AssertionDef, signal: ProbeSignal): string | number | undefined {
  switch (def.source) {
    case "STATUS_CODE":
      return signal.statusCode;
    case "RESPONSE_TIME":
      return signal.responseMs;
    case "HEADER":
      return def.property ? signal.headers?.[def.property.toLowerCase()] : undefined;
    case "BODY_TEXT":
      return signal.body;
    case "BODY_JSON":
      return def.property ? readJsonPath(signal.body, def.property) : undefined;
    case "SSL_EXPIRY_DAYS":
      return signal.cert?.daysUntilExpiry;
    case "DOMAIN_EXPIRY_DAYS":
      return signal.domain?.daysUntilExpiry;
    case "DNS_RECORD":
      // Comparators run against every resolved value joined together, so
      // CONTAINS/EQUALS/MATCHES_REGEX can match any one of several answers
      // (e.g. multiple A records, or one TXT record among many).
      return signal.dns?.values.join(", ");
    default:
      return undefined;
  }
}

/**
 * Validate a reachable probe signal against the monitor's configuration and its
 * custom assertions. Returns only the VIOLATIONS (passing checks are omitted):
 *   • severity "error" → the check is DOWN
 *   • severity "warn"  → the check is DEGRADED
 */
export function evaluateValidations(monitor: MonitorSnapshot, signal: ProbeSignal): ValidationResult[] {
  const violations: ValidationResult[] = [];

  // 1. Expected HTTP status code.
  if (monitor.expectedStatus != null && signal.statusCode != null) {
    if (signal.statusCode !== monitor.expectedStatus) {
      violations.push({
        ok: false,
        severity: "error",
        code: "status_mismatch",
        message: `Expected status ${monitor.expectedStatus}, got ${signal.statusCode}.`,
      });
    }
  }

  // 2. Keyword presence / absence.
  if (monitor.keyword) {
    const present = (signal.body ?? "").includes(monitor.keyword);
    const satisfied = monitor.keywordInverted ? !present : present;
    if (!satisfied) {
      violations.push({
        ok: false,
        severity: "error",
        code: "keyword",
        message: monitor.keywordInverted
          ? `Forbidden keyword "${monitor.keyword}" was present.`
          : `Required keyword "${monitor.keyword}" was missing.`,
      });
    }
  }

  // 3. SSL expiry (when a cert was captured). Explicit SSL_EXPIRY_DAYS
  //    assertions are handled in the custom-assertion loop below; this is the
  //    default safety net: expired → DOWN, near-expiry → DEGRADED.
  if (signal.cert && !monitor.assertions.some((a) => a.source === "SSL_EXPIRY_DAYS")) {
    const days = signal.cert.daysUntilExpiry;
    if (days <= 0) {
      violations.push({
        ok: false,
        severity: "error",
        code: "ssl_expired",
        message: `TLS certificate expired ${Math.abs(days)} day(s) ago.`,
      });
    } else if (days < DEFAULT_SSL_WARN_DAYS) {
      violations.push({
        ok: false,
        severity: "warn",
        code: "ssl_expiring",
        message: `TLS certificate expires in ${days} day(s).`,
      });
    }
  }

  // 4. Domain registration expiry (when RDAP data was captured). Explicit
  //    DOMAIN_EXPIRY_DAYS assertions are handled in the custom-assertion loop
  //    below; this is the default safety net: expired → DOWN, near-expiry →
  //    DEGRADED. Domains renew on much longer cycles than TLS certs, so the
  //    default warning window is wider than SSL's.
  if (signal.domain && !monitor.assertions.some((a) => a.source === "DOMAIN_EXPIRY_DAYS")) {
    const days = signal.domain.daysUntilExpiry;
    if (days <= 0) {
      violations.push({
        ok: false,
        severity: "error",
        code: "domain_expired",
        message: `Domain registration expired ${Math.abs(days)} day(s) ago.`,
      });
    } else if (days < DEFAULT_DOMAIN_WARN_DAYS) {
      violations.push({
        ok: false,
        severity: "warn",
        code: "domain_expiring",
        message: `Domain registration expires in ${days} day(s).`,
      });
    }
  }

  // 5. Custom assertions. A failed assertion is an error unless it only warns
  //    on a soft signal (response time / ssl or domain expiry), which
  //    degrades instead.
  //
  //    Regular-expression assertions share one time budget per check, so a
  //    monitor cannot multiply the per-pattern deadline by its assertion count.
  let regexBudgetMs = REGEX_BUDGET_MS;
  for (const def of monitor.assertions) {
    const actual = resolveActual(def, signal);
    const soft =
      def.source === "RESPONSE_TIME" || def.source === "SSL_EXPIRY_DAYS" || def.source === "DOMAIN_EXPIRY_DAYS";

    if (def.comparator === "MATCHES_REGEX" && actual !== undefined && actual !== null && actual !== "") {
      const started = performance.now();
      const outcome = testRegexBounded(def.expected, String(actual), Math.min(REGEX_TIMEOUT_MS, regexBudgetMs));
      regexBudgetMs -= performance.now() - started;
      if (outcome === "match") continue;
      if (outcome === "timeout") {
        violations.push({
          ok: false,
          severity: soft ? "warn" : "error",
          code: `assert_${def.source.toLowerCase()}`,
          message: `Assertion could not be evaluated: the regular expression for ${def.source} took too long to run. Simplify the pattern (avoid nested repetition such as "(a+)+").`,
        });
        continue;
      }
    } else if (applyComparator(actual, def.comparator, def.expected)) {
      continue;
    }

    violations.push({
      ok: false,
      severity: soft ? "warn" : "error",
      code: `assert_${def.source.toLowerCase()}`,
      message: `Assertion failed: ${def.source} ${def.comparator} ${def.expected} (actual: ${preview(actual)}).`,
    });
  }

  return violations;
}

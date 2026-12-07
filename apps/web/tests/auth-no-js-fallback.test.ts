import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Password forms must never fall back to a GET.
 *
 * An HTML form with no `method` and no `action` submits as GET to the current
 * URL, serialising every field into the query string. Any submit that is not
 * handled by React — JavaScript off, a failed chunk, an inline script the CSP
 * blocked, or a click that beat hydration — therefore puts the password in the
 * address bar, in browser history, and in every access log along the way.
 * Observed before the fix, through a logging proxy:
 *
 *     GET /sign-up?name=<...>&email=<...>&password=<...>
 *
 * Sign-in was identical, with the password of an EXISTING account.
 */

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(join(webRoot, rel), "utf8");

const HAS_PASSWORD_FIELD = /PasswordInput|type="password"|autoComplete="(current|new)-password"/;

interface FormTag {
  file: string;
  line: number;
  hasMethod: boolean;
  hasAction: boolean;
}

/** Every <form> in the app that contains a password field. */
function passwordForms(): FormTag[] {
  const found: FormTag[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".next") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith(".tsx")) continue;

      const src = readFileSync(full, "utf8");
      for (const match of src.matchAll(/<form\b[^>]*>/gs)) {
        const close = src.indexOf("</form>", match.index + match[0].length);
        const body = src.slice(match.index + match[0].length, close === -1 ? undefined : close);
        if (!HAS_PASSWORD_FIELD.test(body)) continue;
        found.push({
          file: full.slice(webRoot.length),
          line: src.slice(0, match.index).split("\n").length,
          hasMethod: match[0].includes("method="),
          hasAction: match[0].includes("action="),
        });
      }
    }
  };

  walk(join(webRoot, "app"));
  walk(join(webRoot, "components"));
  return found.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`));
}

/**
 * Password forms that still submit as GET when unhydrated.
 *
 * Deliberately an exact list rather than a skipped check, so this test is a
 * tripwire in both directions: adding a new password form without
 * `method`/`action` fails here immediately, and fixing one of these fails too,
 * which is the prompt to delete the line. Not fixed in this change because it
 * covers the two unauthenticated entry points; the rest are tracked for a
 * follow-up and are listed here so the debt is visible rather than forgotten.
 */
const KNOWN_UNFIXED = [
  "app/dashboard/settings/profile/page.tsx",   // change password: current + new
  "app/dashboard/settings/security/page.tsx",  // confirm password to enable 2FA
  "app/dashboard/settings/security/page.tsx",  // confirm password to disable 2FA
  "app/reset-password/page.tsx",               // new password + reset token
];

describe("no password form may submit as GET", () => {
  const forms = passwordForms();

  it("finds the password forms at all (guards the scanner itself)", () => {
    // If the heuristic stops matching, every assertion below passes vacuously.
    expect(forms.length).toBeGreaterThanOrEqual(6);
    expect(forms.map((f) => f.file)).toContain("app/sign-up/page.tsx");
    expect(forms.map((f) => f.file)).toContain("app/sign-in/page.tsx");
  });

  it("protects both unauthenticated entry points", () => {
    for (const page of ["app/sign-up/page.tsx", "app/sign-in/page.tsx"]) {
      const form = forms.find((f) => f.file === page);
      expect(form, `${page}: no password form found`).toBeDefined();
      expect(form!.hasMethod, `${page}:${form!.line} has no method=`).toBe(true);
      expect(form!.hasAction, `${page}:${form!.line} has no action=`).toBe(true);
    }
  });

  it("has exactly the known outstanding forms, no more", () => {
    const unfixed = forms.filter((f) => !(f.hasMethod && f.hasAction)).map((f) => f.file);
    // A new leak shows up as an extra entry; a fix shows up as a missing one.
    expect(unfixed.sort()).toEqual([...KNOWN_UNFIXED].sort());
  });
});

describe("the sign-in form, specifically", () => {
  const source = read("app/sign-in/page.tsx");

  it("posts to its own no-JS fallback", () => {
    expect(source).toMatch(/method="post"/);
    expect(source).toMatch(/action="\/sign-in\/unsupported"/);
  });

  it("still prevents the default submit once hydrated", () => {
    // The attributes above must not change the hydrated path.
    expect(source).toMatch(/event\.preventDefault\(\)/);
  });

  it("tells a reader with no JavaScript before they type anything", () => {
    expect(source).toContain("<noscript>");
    expect(source).toMatch(/needs JavaScript/i);
  });

  it("explains a bounced submit without claiming the password was sent", () => {
    expect(source).toMatch(/js.*===.*"required"|"required".*===.*js/);
    expect(source).toMatch(/password was not submitted/i);
  });
});

describe("the fallback routes", () => {
  it("send sign-in back to the form with an explanation, via a relative 303", async () => {
    const { POST, GET } = await import("@/app/sign-in/unsupported/route");

    const posted = await POST();
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe("/sign-in?js=required");
    // Relative on purpose: an absolute Location built from the host Next infers
    // can name a different origin than the browser used, and our own
    // form-action 'self' then blocks the redirect. Observed as 127.0.0.1 ->
    // localhost, which left the user on a form that looked dead.
    expect(posted.headers.get("location")).not.toMatch(/^https?:\/\//);

    const got = await GET();
    expect(got.status).toBe(303);
    expect(got.headers.get("location")).toBe("/sign-in");
  });

  it("cannot read the submitted credentials, because they never receive them", async () => {
    // Structural, not behavioural: a handler that takes no request has no body
    // to read, so a password cannot reach a log from here however the handler
    // is later edited. It also means there is no redirect target to validate,
    // so these routes cannot become an open redirect.
    const signIn = await import("@/app/sign-in/unsupported/route");
    const signUp = await import("@/app/sign-up/unsupported/route");
    for (const [name, handler] of [
      ["sign-in POST", signIn.POST],
      ["sign-in GET", signIn.GET],
      ["sign-up POST", signUp.POST],
      ["sign-up GET", signUp.GET],
    ] as const) {
      expect(handler.length, `${name} accepts an argument`).toBe(0);
    }
  });
});

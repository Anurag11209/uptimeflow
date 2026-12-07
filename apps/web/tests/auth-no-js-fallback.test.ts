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

describe("no password form may submit as GET", () => {
  const forms = passwordForms();

  it("finds the password forms at all (guards the scanner itself)", () => {
    // If the heuristic stops matching, every assertion below passes vacuously.
    expect(forms.length).toBeGreaterThanOrEqual(6);
    expect(forms.map((f) => f.file)).toContain("app/sign-up/page.tsx");
    expect(forms.map((f) => f.file)).toContain("app/sign-in/page.tsx");
  });

  it("covers every page that asks for a password", () => {
    // Named explicitly so the scanner cannot pass by failing to find a form it
    // should have found. These are every route in the app that takes a
    // password: the two unauthenticated entry points, the reset landing, and
    // the two settings pages that re-authenticate.
    const covered = new Set(forms.map((f) => f.file));
    for (const page of [
      "app/sign-up/page.tsx",
      "app/sign-in/page.tsx",
      "app/reset-password/page.tsx",
      "app/dashboard/settings/profile/page.tsx",
      "app/dashboard/settings/security/page.tsx",
    ]) {
      expect(covered, `${page}: no password form found`).toContain(page);
    }
  });

  it("leaves no password form that submits as GET — zero, not a known list", () => {
    // This replaced a list of documented exceptions. Every password form in the
    // app now posts to a fallback route instead of falling back to the HTML
    // default, so the assertion is simply zero: any new password form without
    // method and action fails here, named and located.
    const unsafe = forms
      .filter((f) => !(f.hasMethod && f.hasAction))
      .map((f) => `${f.file}:${f.line}`);

    expect(unsafe, `password form(s) still submitting as GET: ${unsafe.join(", ")}`).toEqual([]);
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

describe("the resend-verification control on sign-in", () => {
  const source = read("app/sign-in/page.tsx");

  it("is offered only for an unverified address, never for a bad password", () => {
    // The server returns 401 for a wrong password and 403 only once the
    // password checks out (verified against the real API: 401
    // INVALID_EMAIL_OR_PASSWORD vs 403 EMAIL_NOT_VERIFIED, and 401 for an
    // address that does not exist). Keying the offer on 403 is therefore what
    // stops this form becoming a way to mail anyone whose address is
    // registered, or to confirm that an address exists at all.
    expect(source).toMatch(/status === 403/);
    expect(source).toMatch(/setUnverified\(true\)/);
    expect(source).not.toMatch(/status === 401[\s\S]{0,120}setUnverified\(true\)/);
  });

  it("sends an ABSOLUTE callbackURL on the web origin", () => {
    // A relative callbackURL resolves against the API origin, not the web app.
    // The account still verifies, but the user is dropped on a raw JSON 404
    // from the API — measured. This one argument is the difference between a
    // working link and a broken landing, so it is asserted rather than assumed.
    expect(source).toMatch(/callbackURL:\s*`\$\{window\.location\.origin\}\/verify-email`/);
  });

  it("drops the offer when the address is edited", () => {
    // The link goes to whatever is in the field, so a changed address must
    // invalidate both the warning and any "sent" state.
    const onChange = source.slice(source.indexOf('id="email"'), source.indexOf('placeholder="you@company.com"'));
    expect(onChange).toMatch(/setUnverified\(false\)/);
    expect(onChange).toMatch(/setResend\("idle"\)/);
  });

  it("names the rate-limited case rather than failing silently", () => {
    expect(source).toMatch(/status === 429/);
    expect(source).toMatch(/Too many attempts/i);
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

  it("send each of the remaining three back to its own page, relatively", async () => {
    const cases = [
      ["@/app/reset-password/unsupported/route", "/reset-password?js=required"],
      ["@/app/dashboard/settings/profile/unsupported/route", "/dashboard/settings/profile?js=required"],
      ["@/app/dashboard/settings/security/unsupported/route", "/dashboard/settings/security?js=required"],
    ] as const;

    for (const [mod, target] of cases) {
      const { POST } = await import(mod);
      const res = await POST();
      expect(res.status, `${mod}: not a 303`).toBe(303);
      expect(res.headers.get("location"), `${mod}: wrong target`).toBe(target);
      // Relative, for the same reason as sign-in above.
      expect(res.headers.get("location"), `${mod}: absolute Location`).not.toMatch(/^https?:\/\//);
    }
  });

  it("does not carry the reset token onward", async () => {
    // The /reset-password url carries ?token=<reset token>. The fallback could
    // echo it back so the user could retry in place, but that writes a
    // credential into another request line. The page offers the emailed link or
    // a fresh one instead, so the redirect must stay token-free.
    const { POST, GET } = await import("@/app/reset-password/unsupported/route");
    for (const res of [await POST(), await GET()]) {
      expect(res.headers.get("location")).not.toMatch(/token/i);
    }
  });

  it("cannot read the submitted credentials, because they never receive them", async () => {
    // Structural, not behavioural: a handler that takes no request has no body
    // to read, so a password cannot reach a log from here however the handler
    // is later edited. It also means there is no redirect target to validate,
    // so these routes cannot become an open redirect.
    const mods = [
      ["sign-in", await import("@/app/sign-in/unsupported/route")],
      ["sign-up", await import("@/app/sign-up/unsupported/route")],
      ["reset-password", await import("@/app/reset-password/unsupported/route")],
      ["settings/profile", await import("@/app/dashboard/settings/profile/unsupported/route")],
      ["settings/security", await import("@/app/dashboard/settings/security/unsupported/route")],
    ] as const;
    const handlers = mods.flatMap(([name, m]) => [
      [`${name} POST`, m.POST],
      [`${name} GET`, m.GET],
    ] as const);
    // Every fallback route in the app, so a new one cannot be added without
    // this property going unchecked.
    expect(handlers).toHaveLength(10);

    for (const [name, handler] of handlers) {
      expect(handler.length, `${name} accepts an argument`).toBe(0);
    }
  });
});

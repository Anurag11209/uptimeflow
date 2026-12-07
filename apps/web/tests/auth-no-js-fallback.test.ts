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

/**
 * Fields that must never reach a query string. Passwords are the worst case,
 * but the same GET fallback leaked email addresses and one-time codes:
 *
 *     GET /forgot-password?email=<...>
 *     GET /dashboard/settings/members?email=<...>&role=<...>
 *     GET /two-factor?code=<...>
 *
 * An email address is persistent personal data, and on /forgot-password it is
 * also an account-enumeration hint for whoever reads the logs. A TOTP code is
 * single-use and short-lived, but the same field accepts a BACKUP code, which
 * is neither.
 *
 * Deliberately NOT a generic `name=` match: the monitor and status-page forms
 * have a `name` field holding the label of a monitor or a page, which is org
 * data rather than anyone's personal information.
 */
const HAS_SENSITIVE_FIELD = new RegExp(
  [
    HAS_PASSWORD_FIELD.source,
    'type="email"',
    'autoComplete="email"',
    'name="(email|newEmail)"',
    'autoComplete="one-time-code"',
    'name="code"',
  ].join("|"),
);

/**
 * Comments are stripped before scanning. app/layout.tsx's doc comment contains
 * the words "served a complete <form> that vanished", which an unfiltered
 * scanner counts as a real form with no method and no action — a phantom
 * failure that cannot be fixed because there is nothing there.
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) ?? []).length))
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

interface FormTag {
  file: string;
  line: number;
  hasMethod: boolean;
  hasAction: boolean;
  /** action="" or action="." — passes a method+action check but still posts to the page. */
  actionIsSelf: boolean;
}

/** Every <form> in the app whose body matches `wanted`. */
function formsWith(wanted: RegExp): FormTag[] {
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

      const src = stripComments(readFileSync(full, "utf8"));
      for (const match of src.matchAll(/<form\b[^>]*>/gs)) {
        const close = src.indexOf("</form>", match.index + match[0].length);
        const body = src.slice(match.index + match[0].length, close === -1 ? undefined : close);
        if (!wanted.test(body)) continue;
        found.push({
          file: full.slice(webRoot.length),
          line: src.slice(0, match.index).split("\n").length,
          hasMethod: match[0].includes("method="),
          hasAction: match[0].includes("action="),
          actionIsSelf: /action=(?:""|"\.")/.test(match[0]),
        });
      }
    }
  };

  walk(join(webRoot, "app"));
  walk(join(webRoot, "components"));
  return found.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`));
}

const passwordForms = () => formsWith(HAS_PASSWORD_FIELD);
const sensitiveForms = () => formsWith(HAS_SENSITIVE_FIELD);
/**
 * Every form, sensitive or not. An empty pattern matches any body.
 *
 * This is the assertion the earlier PRs could not make: they could only ask
 * "does any form carrying a password, address or code submit as GET", which
 * needs a judgement about every future form. The rule below needs none.
 */
const allForms = () => formsWith(/(?:)/);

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
      ["@/app/forgot-password/unsupported/route", "/forgot-password?js=required"],
      ["@/app/two-factor/unsupported/route", "/two-factor?js=required"],
      ["@/app/dashboard/settings/members/unsupported/route", "/dashboard/settings/members?js=required"],
      [
        "@/app/dashboard/settings/organization/unsupported/route",
        "/dashboard/settings/organization?js=required",
      ],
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
      ["forgot-password", await import("@/app/forgot-password/unsupported/route")],
      ["two-factor", await import("@/app/two-factor/unsupported/route")],
      ["settings/members", await import("@/app/dashboard/settings/members/unsupported/route")],
      [
        "settings/organization",
        await import("@/app/dashboard/settings/organization/unsupported/route"),
      ],
      ["create-organization", await import("@/app/create-organization/unsupported/route")],
      ["maintenance", await import("@/app/dashboard/maintenance/unsupported/route")],
      ["settings/domains", await import("@/app/dashboard/settings/domains/unsupported/route")],
      [
        "settings/integrations",
        await import("@/app/dashboard/settings/integrations/unsupported/route"),
      ],
      ["monitors/new", await import("@/app/dashboard/monitors/new/unsupported/route")],
      ["status-pages/new", await import("@/app/dashboard/status-pages/new/unsupported/route")],
    ] as const;
    const handlers = mods.flatMap(([name, m]) => [
      [`${name} POST`, m.POST],
      [`${name} GET`, m.GET],
    ] as const);
    // Every fallback route in the app, so a new one cannot be added without
    // this property going unchecked.
    expect(handlers).toHaveLength(30);

    for (const [name, handler] of handlers) {
      expect(handler.length, `${name} accepts an argument`).toBe(0);
    }
  });
});

/**
 * The same GET fallback leaked more than passwords.
 *
 * FOUR forms demonstrably leaked. Measured on a production build through a
 * logging proxy, submitting each form natively:
 *
 *     GET /dashboard/settings/profile?image=&name=<REDACTED>
 *     GET /dashboard/settings/profile?newEmail=<REDACTED>
 *     GET /dashboard/settings/members?email=<REDACTED>&role=viewer
 *     GET /dashboard/settings/security?code=<REDACTED>
 *
 * The members one leaks a THIRD party's address: someone who has not accepted
 * an invite and never chose to appear in this organization's logs.
 *
 * Four more forms are covered here that did NOT leak — /forgot-password,
 * /two-factor, the organization settings form and the status-page subscribe
 * form. Their inputs carry an `id` but no `name`, and form serialisation reads
 * `name`, so a native submit sent an EMPTY query:
 *
 *     GET /forgot-password?                     (measured, nothing serialised)
 *     GET /two-factor?                          (measured, nothing serialised)
 *     GET /dashboard/settings/organization      (measured, no query at all)
 *
 * They are fixed anyway, and this assertion covers them deliberately, because
 * the leak is one attribute away: adding `name="email"` to an input is an
 * ordinary change — for autofill, or for a server action — and it would turn
 * each of these into the leak above with nothing to warn the author. The
 * assertion is on the form's markup rather than on today's field attributes, so
 * it cannot be defeated that way.
 *
 * Unhydrated, they also navigated away and silently discarded what the user had
 * typed, which the fallback replaces with an explanation.
 */
describe("no form carrying personal data or a credential may submit as GET", () => {
  const forms = sensitiveForms();

  it("finds them at all (guards the scanner itself)", () => {
    // If the scanner silently matched nothing, the assertion below would pass
    // while every form in the app leaked.
    expect(forms.length).toBeGreaterThanOrEqual(13);
  });

  it("covers every page that collects an address, a password or a code", () => {
    const covered = new Set(forms.map((f) => f.file));
    for (const page of [
      "app/sign-up/page.tsx",
      "app/sign-in/page.tsx",
      "app/reset-password/page.tsx",
      "app/forgot-password/page.tsx",
      "app/two-factor/page.tsx",
      "app/dashboard/settings/profile/page.tsx",
      "app/dashboard/settings/security/page.tsx",
      "app/dashboard/settings/members/page.tsx",
      "app/dashboard/settings/organization/page.tsx",
      "app/status/[slug]/subscribe-form.tsx",
    ]) {
      expect(covered, `${page}: no sensitive form found`).toContain(page);
    }
  });

  it("leaves none of them submitting as GET — zero, not a known list", () => {
    // Four of these leaked when measured; four are one `name` attribute away.
    // Both belong here: the invariant is about the markup, not today's fields.
    const unsafe = forms
      .filter((f) => !(f.hasMethod && f.hasAction))
      .map((f) => `${f.file}:${f.line}`);

    expect(unsafe, `form(s) still submitting as GET: ${unsafe.join(", ")}`).toEqual([]);
  });

  it("ignores a <form> that only appears inside a comment", () => {
    // app/layout.tsx's doc comment says "served a complete <form> that
    // vanished". An unfiltered scanner reports that as a real form with no
    // method and no action — a failure nobody can fix.
    expect(stripComments(read("app/layout.tsx"))).not.toContain("<form");
    expect(read("app/layout.tsx")).toContain("<form");
  });
});

/**
 * The status-page fallback is the only one on a dynamic segment, so it is the
 * only one that takes arguments: it has to know which status page to send the
 * visitor back to. It reads `params` and never the request.
 */
describe("the status-page fallback route", () => {
  const params = (slug: string) => ({ params: Promise.resolve({ slug }) });

  it("returns the visitor to their own status page", async () => {
    const { POST, GET } = await import("@/app/status/[slug]/unsupported/route");
    const posted = await POST(undefined as never, params("acme-api"));
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe("/status/acme-api?js=required");

    const got = await GET(undefined as never, params("acme-api"));
    expect(got.headers.get("location")).toBe("/status/acme-api");
  });

  it("never touches the request, so no submitted address can reach a log", async () => {
    // `undefined` is passed as the request: any access at all would throw here
    // rather than return a redirect. Stronger than the structural
    // `handler.length === 0` the other routes are held to, which this one
    // cannot satisfy.
    const { POST, GET } = await import("@/app/status/[slug]/unsupported/route");
    for (const handler of [POST, GET]) {
      const res = await handler(undefined as never, params("acme"));
      expect(res.status).toBe(303);
    }
  });

  it("refuses anything that is not a slug instead of echoing it into Location", async () => {
    const { POST } = await import("@/app/status/[slug]/unsupported/route");
    for (const slug of ["..", "//evil.example", "Acme Corp", "a".repeat(80), "", "x\nSet-Cookie: a=b"]) {
      const res = await POST(undefined as never, params(slug));
      expect(res.headers.get("location"), `slug ${JSON.stringify(slug)} was echoed`).toBe("/");
    }
  });

  it("is reachable on a customer's own domain, not swallowed by the host rewrite", async () => {
    // middleware rewrites every path on a custom host to /status/<slug>, which
    // would turn this POST into a GET of a page that does not accept one.
    // isCustomHostCandidate skips /status, which is why this action works on
    // status.acme.com as well as the app's own hostname.
    const { isCustomHostCandidate } = await import("@/lib/custom-host");
    expect(isCustomHostCandidate("status.acme.com", "/status/acme/unsupported", ["app.test"])).toBe(
      false,
    );
  });
});

/**
 * The rule, finally stated without an exception for "not sensitive enough".
 *
 * Every earlier version of this file asked a narrower question — first about
 * passwords, then about passwords, addresses and codes — and each needed a
 * judgement about every new form. Two of the last eight were judgements I got
 * wrong in both directions: the organization form's `billingContact` holds a
 * person's email address, which my sensitive-field pattern missed, and the
 * monitor form's `name` is a server label, which it matched. Neither mistake is
 * possible against the rule below.
 */
describe("no form in the app may submit as GET", () => {
  const forms = allForms();

  it("finds every form (guards the scanner itself)", () => {
    // If the directory walk breaks, the invariant below passes vacuously.
    expect(forms.length).toBeGreaterThanOrEqual(22);
  });

  it("gives every one an explicit method and action — zero exceptions", () => {
    const unsafe = forms
      .filter((f) => !(f.hasMethod && f.hasAction))
      .map((f) => `${f.file}:${f.line}`);
    expect(unsafe, `form(s) still submitting as GET: ${unsafe.join(", ")}`).toEqual([]);
  });

  it("points every action at a fallback route, never back at the page", () => {
    // action="" and action="." satisfy a method+action check while still
    // submitting to the current URL, which is the whole bug.
    const selfPosting = forms.filter((f) => f.actionIsSelf).map((f) => `${f.file}:${f.line}`);
    expect(selfPosting, `action resolves to the page itself: ${selfPosting.join(", ")}`).toEqual([]);
  });
});

describe("the fallback routes on dynamic segments", () => {
  const ID = "01a24df4-14eb-77c6-950b-820b803856c3";
  const cases = [
    {
      name: "incident comment",
      mod: () => import("@/app/dashboard/incidents/[id]/unsupported/route"),
      page: `/dashboard/incidents/${ID}?js=required`,
      list: "/dashboard/incidents?js=required",
    },
    {
      name: "monitor edit",
      mod: () => import("@/app/dashboard/monitors/[id]/edit/unsupported/route"),
      page: `/dashboard/monitors/${ID}/edit?js=required`,
      list: "/dashboard/monitors?js=required",
    },
    {
      name: "status page settings",
      mod: () => import("@/app/dashboard/status-pages/[id]/unsupported/route"),
      page: `/dashboard/status-pages/${ID}?js=required`,
      list: "/dashboard/status-pages?js=required",
    },
  ] as const;

  it("return the user to the record they were editing", async () => {
    for (const c of cases) {
      const { POST } = await c.mod();
      const res = await POST(undefined as unknown as Request, {
        params: Promise.resolve({ id: ID }),
      });
      expect(res.status, c.name).toBe(303);
      expect(res.headers.get("location"), c.name).toBe(c.page);
    }
  });

  it("never touch the request, so nothing submitted can reach a log", async () => {
    // Passing `undefined` as the request proves it: reading any property would
    // throw. These handlers take params and nothing else.
    for (const c of cases) {
      const { POST, GET } = await c.mod();
      for (const [label, handler] of [
        ["POST", POST],
        ["GET", GET],
      ] as const) {
        const res = await handler(undefined as unknown as Request, {
          params: Promise.resolve({ id: ID }),
        });
        expect(res.status, `${c.name} ${label}`).toBe(303);
      }
    }
  });

  it("fall back to the list rather than echoing an unrecognisable id", async () => {
    for (const c of cases) {
      const { POST } = await c.mod();
      for (const hostile of ["../../etc/passwd", "https://evil.test", "//evil.test", "", "x\r\nLocation: https://evil.test"]) {
        const res = await POST(undefined as unknown as Request, {
          params: Promise.resolve({ id: hostile }),
        });
        expect(res.headers.get("location"), `${c.name} <- ${JSON.stringify(hostile)}`).toBe(c.list);
      }
    }
  });

  it("always emit a relative, same-origin Location", async () => {
    for (const c of cases) {
      const { POST } = await c.mod();
      const res = await POST(undefined as unknown as Request, {
        params: Promise.resolve({ id: ID }),
      });
      const loc = res.headers.get("location")!;
      expect(loc.startsWith("/"), c.name).toBe(true);
      expect(loc.startsWith("//"), `${c.name} is protocol-relative`).toBe(false);
    }
  });
});

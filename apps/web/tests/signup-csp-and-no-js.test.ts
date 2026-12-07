import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildCsp } from "@/lib/csp";

/**
 * The signup page did not work in any CSP-enforcing browser.
 *
 * middleware.ts mints a per-request nonce into `script-src`. Next only learns
 * that nonce from the Content-Security-Policy REQUEST header while rendering,
 * so a page prerendered at BUILD time shipped with no `nonce` attribute at all
 * — and a nonce in `script-src` makes the browser refuse every inline script
 * that lacks one. React's external chunks still loaded, found no RSC payload,
 * and discarded the server-rendered markup: the form was served and then
 * vanished. Measured before the fix: 19 scripts needing a nonce, 0 carrying
 * one, and 5 of 5 browser signups never reached the API.
 *
 * Separately, the form declared neither `method` nor `action`, so any submit
 * that beat hydration used the HTML default — GET to the current URL — and put
 * the password in the query string. `GET /sign-up?name=…&email=…&password=…`
 * was observed in a server access log.
 */

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");

describe("the CSP keeps its teeth", () => {
  const csp = buildCsp("TESTNONCE123456789012==", { apiOrigin: "http://api.test" });
  const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src"))!;

  it("gates inline scripts on a nonce", () => {
    expect(scriptSrc).toContain("'nonce-TESTNONCE123456789012=='");
  });

  it("does not fall back to unsafe-inline or unsafe-eval for scripts", () => {
    // The whole point of the nonce. Granting these would 'fix' hydration by
    // removing the protection instead.
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(scriptSrc).not.toContain("unsafe-eval");
  });

  it("keeps the other hardening directives", () => {
    for (const directive of [
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(directive);
    }
  });

  it("still allows the form to post to our own origin", () => {
    // /sign-up/unsupported is same-origin, so form-action 'self' permits the
    // no-JS fallback. A stricter form-action would break it silently.
    expect(csp).toContain("form-action 'self'");
  });
});

describe("a nonce CSP and static prerendering cannot both hold", () => {
  it("the root layout renders every route per request", () => {
    // Asserted against the source because the layout imports next/font, which
    // will not load outside a Next build. Reverting this line is what broke
    // every page: a build-time render has no request to read the nonce from.
    expect(read("app/layout.tsx")).toMatch(/export const dynamic = "force-dynamic"/);
  });
});

describe("the signup form cannot leak a password into a URL", () => {
  const source = read("app/sign-up/page.tsx");

  it("declares an explicit POST method", () => {
    // Without this the HTML default is GET, which serialises every field —
    // password included — into the query string, the address bar, history and
    // the access log.
    expect(source).toMatch(/method="post"/);
  });

  it("posts somewhere that is not the form's own page", () => {
    expect(source).toMatch(/action="\/sign-up\/unsupported"/);
  });

  it("tells a reader with no JavaScript before they type anything", () => {
    expect(source).toContain("<noscript>");
    expect(source).toMatch(/needs JavaScript/i);
  });

  it("still prevents the default submit once hydrated", () => {
    // The attributes above must not change the hydrated path.
    expect(source).toMatch(/event\.preventDefault\(\)/);
  });
});

describe("the no-JS POST target", () => {
  it("redirects back to the form with an explanation, via 303", async () => {
    const { POST } = await import("@/app/sign-up/unsupported/route");
    const res = await POST();

    // 303 so the browser follows with GET: a reload cannot repost credentials.
    expect(res.status).toBe(303);
    // Relative on purpose: an absolute Location built from the host Next infers
    // can point at a different origin than the browser actually used, and our
    // own form-action 'self' then blocks the redirect, leaving the user on a
    // form that looks dead. Observed locally as 127.0.0.1 -> localhost.
    expect(res.headers.get("location")).toBe("/sign-up?js=required");
    expect(res.headers.get("location")).not.toMatch(/^https?:\/\//);
  });

  it("cannot read the submitted credentials, because it never receives them", async () => {
    const { POST, GET } = await import("@/app/sign-up/unsupported/route");
    // Structural, not behavioural: a handler that takes no request has no body
    // to read, so the password cannot reach a log from here however the handler
    // is later edited. Asserting "did not read it" would pass just as happily
    // on a version that could.
    expect(POST.length).toBe(0);
    expect(GET.length).toBe(0);
  });

  it("sends a stray GET back to the form", async () => {
    const { GET } = await import("@/app/sign-up/unsupported/route");
    const res = await GET();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/sign-up");
  });
});

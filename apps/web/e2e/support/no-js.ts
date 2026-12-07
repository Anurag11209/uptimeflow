import { expect, type BrowserContext, type Page } from "@playwright/test";

/**
 * Shared no-JS fallback harness.
 *
 * Extracted when the second spec needed the same stubs. Keeping two copies of a
 * session stub is how one of them quietly stops matching the endpoints the app
 * actually calls — which already happened once here: the settings pages read
 * /v1/*, not /api/*, so a stub answering only /api/ left the pages on their
 * loading skeleton and the tests passed without ever rendering a form.
 */

// Synthetic, and distinctive so the leak assertions can search for them.
export const PROBE_EMAIL = "synthetic-probe-DO-NOT-USE-4a19@example.test";
export const PROBE_NAME = "SyntheticProbeName-DO-NOT-USE-4a19";
export const PROBE_CODE = "424242";

export const USER = {
  id: "usr_e2e_0000000000",
  name: "Settings Probe",
  email: "settings-probe@example.test",
  emailVerified: true,
  image: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

export const ORG_ID = "org_e2e_0000000000";

export const ORG = {
  id: ORG_ID,
  name: "Probe Org",
  slug: "probe-org",
  logo: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

/**
 * middleware.ts gates /dashboard on cookie presence only, so a placeholder
 * cookie is enough to be let through; everything the page then believes comes
 * from these stubs.
 *
 * The settings pages read the API at /v1/*, NOT /api/*, and the organization
 * page disables every input unless the member's role grants
 * organization:update — so an owner membership is what makes the form fillable.
 * A stub that only answered /api/ left both pages on their loading skeleton,
 * which looks exactly like a passing no-op.
 */
export async function signedIn(context: BrowserContext, page: Page) {
  await context.addCookies([
    {
      name: "better-auth.session_token",
      value: "e2e-placeholder-not-a-real-session",
      domain: "127.0.0.1",
      path: "/",
    },
  ]);

  const json = (body: unknown) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

  // Registered first so the specific routes below take precedence: Playwright
  // matches in reverse registration order.
  await page.route(/\/v1\//, (route) => route.fulfill(json({ items: [], nextCursor: null })));

  await page.route(/\/v1\/me$/, (route) =>
    route.fulfill(
      json({
        user: { ...USER, twoFactorEnabled: false },
        activeOrganizationId: ORG_ID,
        memberships: [
          { id: "mem_e2e", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z", organization: ORG },
        ],
      }),
    ),
  );

  await page.route(new RegExp(`/v1/organizations/${ORG_ID}$`), (route) =>
    route.fulfill(
      json({
        ...ORG,
        timezone: "UTC",
        billingContact: null,
        defaultRegion: null,
        defaultAlertPolicyId: null,
      }),
    ),
  );

  await page.route(/\/api\/auth\/get-session/, (route) =>
    route.fulfill(
      json({
        session: { id: "ses_e2e", userId: USER.id, expiresAt: "2099-01-01T00:00:00.000Z" },
        user: { ...USER, twoFactorEnabled: false },
      }),
    ),
  );
}

/** Submit a form the way a browser does when no handler is attached. */
export async function nativeSubmit(page: Page, fieldId: string) {
  await page.evaluate((id) => {
    const form = document.getElementById(id)?.closest("form");
    if (!form) throw new Error(`no form around #${id}`);
    HTMLFormElement.prototype.submit.call(form);
  }, fieldId);
  // A plain wait, NOT waitForURL(/js=required/): before the fix the native GET
  // navigates somewhere else entirely, and waiting for a url that never arrives
  // reports a timeout instead of the leak.
  await page.waitForTimeout(3000);
}

export function watch(page: Page) {
  const urls: string[] = [];
  const navigations: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) navigations.push(f.url());
  });
  return { urls, navigations };
}

export function expectNoLeak(
  seen: { urls: string[]; navigations: string[] },
  fallback: string,
  page: Page,
) {
  const dirty = (u: string) =>
    u.includes(PROBE_EMAIL) ||
    u.includes(PROBE_NAME) ||
    u.includes(encodeURIComponent(PROBE_EMAIL)) ||
    /[?&](name|image|newEmail|email|role|code|billingContact)=/.test(u);

  const leakedUrls = seen.urls.filter(dirty);
  expect(leakedUrls, `leaked into a request URL: ${leakedUrls.join(", ")}`).toEqual([]);
  const leakedNavs = seen.navigations.filter(dirty);
  expect(leakedNavs, `leaked into a history entry: ${leakedNavs.join(", ")}`).toEqual([]);

  expect(seen.urls.some((u) => u.includes(fallback)), `nothing posted to ${fallback}`).toBe(true);
  expect(page.url(), "did not land back with ?js=required").toContain("js=required");
}

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * The remaining forms on the auth and settings surfaces, which had the same GET
 * fallback as the password forms.
 *
 * Four of them demonstrably leaked. Measured on a production build:
 *
 *     GET /dashboard/settings/profile?image=&name=<REDACTED>
 *     GET /dashboard/settings/profile?newEmail=<REDACTED>
 *     GET /dashboard/settings/members?email=<REDACTED>&role=viewer
 *     GET /dashboard/settings/security?code=<REDACTED>
 *
 * Four did NOT: /forgot-password, /two-factor, the organization form and the
 * status-page subscribe form have inputs with an `id` but no `name`, and form
 * serialisation reads `name`, so their native submit sent an empty query. They
 * still navigated away and discarded what the user typed, and one added `name`
 * would make each a leak — so they are fixed, and asserted on here, as markup
 * rather than as a function of today's field attributes.
 *
 * The status-page subscribe form is covered by the unit test instead: its page
 * is a server component that fetches from the API, and this job runs the web
 * build with no API behind it.
 */

// Synthetic, and distinctive so the leak assertions can search for them.
const PROBE_EMAIL = "synthetic-probe-DO-NOT-USE-4a19@example.test";
const PROBE_NAME = "SyntheticProbeName-DO-NOT-USE-4a19";
const PROBE_CODE = "424242";

const USER = {
  id: "usr_e2e_0000000000",
  name: "Settings Probe",
  email: "settings-probe@example.test",
  emailVerified: true,
  image: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const ORG_ID = "org_e2e_0000000000";

const ORG = {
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
async function signedIn(context: BrowserContext, page: Page) {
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
async function nativeSubmit(page: Page, fieldId: string) {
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

function watch(page: Page) {
  const urls: string[] = [];
  const navigations: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) navigations.push(f.url());
  });
  return { urls, navigations };
}

function expectNoLeak(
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

// ─── The four that genuinely leaked ──────────────────────────────────────────

test("profile display name: an unhydrated submit posts instead of leaking", async ({
  context,
  page,
}) => {
  await signedIn(context, page);
  await page.goto("/dashboard/settings/profile", { waitUntil: "networkidle" });
  await page.waitForSelector("#name");

  const seen = watch(page);
  await page.fill("#name", PROBE_NAME);
  await nativeSubmit(page, "name");

  expectNoLeak(seen, "/dashboard/settings/profile/unsupported", page);
  await expect(page.getByText(/Nothing was submitted and nothing has changed/i)).toBeVisible();
});

test("profile email change: an unhydrated submit posts instead of leaking", async ({
  context,
  page,
}) => {
  await signedIn(context, page);
  await page.goto("/dashboard/settings/profile", { waitUntil: "networkidle" });
  await page.waitForSelector("#new-email");

  const seen = watch(page);
  await page.fill("#new-email", PROBE_EMAIL);
  await nativeSubmit(page, "new-email");

  expectNoLeak(seen, "/dashboard/settings/profile/unsupported", page);
});

test("member invite: a third party's address does not reach the URL", async ({
  context,
  page,
}) => {
  await signedIn(context, page);
  await page.goto("/dashboard/settings/members", { waitUntil: "networkidle" });
  await page.waitForSelector("#invite-email");

  const seen = watch(page);
  await page.fill("#invite-email", PROBE_EMAIL);
  await nativeSubmit(page, "invite-email");

  expectNoLeak(seen, "/dashboard/settings/members/unsupported", page);
  await expect(page.getByText(/Nothing was submitted and nothing has changed/i)).toBeVisible();
});

// ─── The ones that did not leak, held to the same contract ───────────────────

test("organization settings: an unhydrated submit posts instead of navigating away", async ({
  context,
  page,
}) => {
  await signedIn(context, page);
  await page.goto("/dashboard/settings/organization", { waitUntil: "networkidle" });
  await page.waitForSelector("#billingContact");

  const seen = watch(page);
  await page.fill("#billingContact", PROBE_EMAIL);
  await nativeSubmit(page, "billingContact");

  expectNoLeak(seen, "/dashboard/settings/organization/unsupported", page);
});

test.describe("with JavaScript disabled", () => {
  test.use({ javaScriptEnabled: false });

  test("forgot-password explains itself instead of silently discarding the address", async ({
    page,
  }) => {
    const seen = watch(page);
    await page.goto("/forgot-password", { waitUntil: "load" });

    // Served without JavaScript at all, unlike the settings pages.
    await expect(page.locator("form")).toHaveCount(1);
    await expect(page.locator("noscript")).toHaveCount(1);

    await page.fill("#email", PROBE_EMAIL);
    // Located via the form itself rather than its action attribute, so this
    // fails on the explicit assertions below rather than on a missing selector.
    await page.locator("form button[type=submit]").first().click();
    await page.waitForTimeout(3000);

    expectNoLeak(seen, "/forgot-password/unsupported", page);
    await expect(page.getByText(/We could not send a reset link/i)).toBeVisible();
  });

  test("two-factor explains itself instead of silently discarding the code", async ({ page }) => {
    const seen = watch(page);
    await page.goto("/two-factor", { waitUntil: "load" });

    await expect(page.locator("form")).toHaveCount(1);
    await expect(page.locator("noscript")).toHaveCount(1);

    await page.fill("#code", PROBE_CODE);
    // Located via the form itself rather than its action attribute, so this
    // fails on the explicit assertions below rather than on a missing selector.
    await page.locator("form button[type=submit]").first().click();
    await page.waitForTimeout(3000);

    expectNoLeak(seen, "/two-factor/unsupported", page);
    await expect(page.getByText(/We could not check your code/i)).toBeVisible();
  });
});

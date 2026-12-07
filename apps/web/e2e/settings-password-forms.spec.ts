import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * The three password confirmations on the settings pages: change-password on
 * the profile page, and the two that re-authenticate on the security page
 * (begin enabling 2FA, and disable it).
 *
 * All three declared neither `method` nor `action`, so a submit with no handler
 * attached became a GET to the current page with the account's live password in
 * the query string — `?currentPassword=…&newPassword=…` and `?password=…`.
 *
 * Unlike /reset-password, these forms sit behind a client-side session, so they
 * are not in the HTML a browser with JavaScript off receives: the leak needed
 * hydration to have started and then not finished. These tests therefore
 * reproduce the native path directly, by calling HTMLFormElement.prototype
 * .submit(), which fires no submit event at all — so React's onSubmit never
 * runs and what happens next is decided purely by the form's own markup. That
 * is the same thing the browser does before a handler is attached.
 *
 * The API is stubbed and the session faked, because what is under test is the
 * page's markup, not Better Auth.
 */

// Synthetic, and distinctive so the leak assertions can search for it.
const SYNTHETIC_PASSWORD = "SyntheticTestPassword-DO-NOT-USE-c93f07";

const USER = {
  id: "usr_e2e_0000000000",
  name: "Settings Probe",
  email: "settings-probe@example.test",
  emailVerified: true,
  image: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/**
 * middleware.ts gates /dashboard on the mere presence of a session cookie, so a
 * placeholder is enough to be let through to the page; the page itself believes
 * the stubbed get-session response.
 */
async function signedIn(context: BrowserContext, page: Page, twoFactorEnabled: boolean) {
  await context.addCookies([
    {
      name: "better-auth.session_token",
      value: "e2e-placeholder-not-a-real-session",
      domain: "127.0.0.1",
      path: "/",
    },
  ]);
  await page.route(/\/api\/auth\/get-session/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        session: {
          id: "ses_e2e_0000000000",
          userId: USER.id,
          expiresAt: "2099-01-01T00:00:00.000Z",
          token: "e2e-placeholder-not-a-real-session",
        },
        user: { ...USER, twoFactorEnabled },
      }),
    }),
  );
  // Anything else the dashboard chrome asks the API for: an empty, valid answer
  // keeps the page rendering without the test depending on those endpoints.
  await page.route(/\/api\/(?!auth\/get-session)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
  );
}

/** Submit a form the way a browser does when no handler is attached. */
async function nativeSubmit(page: Page, fieldId: string) {
  return page.evaluate((id) => {
    const field = document.getElementById(id);
    const form = field?.closest("form");
    if (!form) throw new Error(`no form around #${id}`);
    HTMLFormElement.prototype.submit.call(form);
  }, fieldId);
}

interface Observed {
  urls: string[];
  navigations: string[];
}

function observe(page: Page): Observed {
  const urls: string[] = [];
  const navigations: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) navigations.push(f.url());
  });
  return { urls, navigations };
}

/**
 * Deliberately NOT a waitForURL(/js=required/): before the fix the native
 * submit navigates straight to ?password=… , and waiting for a url that will
 * never arrive reports a timeout instead of the leak. A plain wait lets the
 * leak assertions run and name what leaked.
 */
const AFTER_SUBMIT_MS = 3000;

function expectNoLeak({ urls, navigations }: Observed, fallback: string) {
  const leakedUrls = urls.filter(
    (u) =>
      u.includes(SYNTHETIC_PASSWORD) ||
      /[?&](password|currentPassword|newPassword)=/.test(u),
  );
  expect(leakedUrls, `password appeared in a request URL: ${leakedUrls.join(", ")}`).toEqual([]);

  const leakedNavs = navigations.filter((u) => u.includes(SYNTHETIC_PASSWORD));
  expect(leakedNavs, `password appeared in a history entry: ${leakedNavs.join(", ")}`).toEqual([]);

  expect(urls.some((u) => u.includes(fallback)), `nothing posted to ${fallback}`).toBe(true);
}

function expectBounced(page: Page) {
  expect(page.url(), "did not land back on the page with ?js=required").toContain("js=required");
}

test("profile change-password: an unhydrated submit posts instead of leaking", async ({
  context,
  page,
}) => {
  await signedIn(context, page, false);
  await page.goto("/dashboard/settings/profile", { waitUntil: "networkidle" });
  await page.waitForSelector("#current-password");

  const seen = observe(page);
  await page.fill("#current-password", SYNTHETIC_PASSWORD);
  await page.fill("#new-password", SYNTHETIC_PASSWORD);
  await nativeSubmit(page, "current-password");
  await page.waitForTimeout(AFTER_SUBMIT_MS);

  expectNoLeak(seen, "/dashboard/settings/profile/unsupported");
  expectBounced(page);
  await expect(
    page.getByText(/Nothing was submitted and nothing has changed/i),
  ).toBeVisible();
  await expect(page.getByText(/Reload the page and try again/i)).toBeVisible();
});

test("security, enabling 2FA: an unhydrated submit posts instead of leaking", async ({
  context,
  page,
}) => {
  await signedIn(context, page, false);
  await page.goto("/dashboard/settings/security", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Enable 2FA/i }).click();
  await page.waitForSelector("#enable-password");

  const seen = observe(page);
  await page.fill("#enable-password", SYNTHETIC_PASSWORD);
  await nativeSubmit(page, "enable-password");
  await page.waitForTimeout(AFTER_SUBMIT_MS);

  expectNoLeak(seen, "/dashboard/settings/security/unsupported");
  expectBounced(page);
  await expect(
    page.getByText(/Nothing was submitted and nothing has changed/i),
  ).toBeVisible();
});

test("security, disabling 2FA: an unhydrated submit posts instead of leaking", async ({
  context,
  page,
}) => {
  await signedIn(context, page, true);
  await page.goto("/dashboard/settings/security", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Disable 2FA/i }).click();
  await page.waitForSelector("#disable-password");

  const seen = observe(page);
  await page.fill("#disable-password", SYNTHETIC_PASSWORD);
  await nativeSubmit(page, "disable-password");
  await page.waitForTimeout(AFTER_SUBMIT_MS);

  expectNoLeak(seen, "/dashboard/settings/security/unsupported");
  expectBounced(page);
  await expect(
    page.getByText(/Nothing was submitted and nothing has changed/i),
  ).toBeVisible();
});

test("with JavaScript, the change-password form never touches the fallback", async ({
  context,
  page,
}) => {
  await signedIn(context, page, false);
  const changePosts: string[] = [];
  await page.route(/\/api\/auth\/change-password/, (route) => {
    changePosts.push(route.request().url());
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ message: "Current password is incorrect." }),
    });
  });

  await page.goto("/dashboard/settings/profile", { waitUntil: "networkidle" });
  await page.waitForSelector("#current-password");

  const seen = observe(page);
  await page.fill("#current-password", SYNTHETIC_PASSWORD);
  await page.fill("#new-password", SYNTHETIC_PASSWORD);
  // Located via a field rather than the action attribute, so this test is about
  // the hydrated path in either version rather than failing to find a form.
  await page
    .locator("form")
    .filter({ has: page.locator("#current-password") })
    .locator("button[type=submit]")
    .click();
  await page.waitForTimeout(2500);

  // Hydrated, onSubmit calls preventDefault: the markup's action is never used.
  expect(seen.urls.some((u) => u.includes("/unsupported"))).toBe(false);
  expect(seen.urls.filter((u) => u.includes(SYNTHETIC_PASSWORD))).toEqual([]);
  expect(changePosts).toHaveLength(1);
});

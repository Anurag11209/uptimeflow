import { expect, test } from "@playwright/test";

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

import {
  PROBE_CODE,
  PROBE_EMAIL,
  PROBE_NAME,
  expectNoLeak,
  nativeSubmit,
  signedIn,
  watch,
} from "./support/no-js";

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

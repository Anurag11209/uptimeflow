import { expect, test } from "@playwright/test";
import { VERIFICATION_UNRECOGNIZED_BROWSER } from "@backend-uptime/shared";

/**
 * The page a verification link lands on.
 *
 * The API refuses a link opened in a browser it cannot tie to the account —
 * another device, a mail app's built-in browser, or somebody who did not
 * create the account — and redirects here with a code of its own. The generic
 * "that link is invalid" message would be wrong for it: the link is fine, the
 * address simply is not verified yet, and the way forward is to sign in. A
 * page that said "Email verified" would be worse.
 *
 * Nothing is fetched by this page, so there is no API to stub.
 */

test("a link opened in the wrong browser is explained, with a way forward", async ({ page }) => {
  await page.goto(`/verify-email?error=${VERIFICATION_UNRECOGNIZED_BROWSER}`, {
    waitUntil: "networkidle",
  });

  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await expect(page.getByText(/not verified yet/i)).toBeVisible();
  await expect(page.getByText(/sign in here/i)).toBeVisible();
  await expect(page.getByText(/Nothing has been activated/i)).toBeVisible();

  // Neither a success nor a broken link.
  await expect(page.getByText("Email verified")).toHaveCount(0);
  await expect(page.getByText(/invalid or was already used/i)).toHaveCount(0);

  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("an expired link is still reported as expired", async ({ page }) => {
  await page.goto("/verify-email?error=TOKEN_EXPIRED", { waitUntil: "networkidle" });

  await expect(page.getByRole("heading", { name: "Link expired" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toHaveCount(0);
});

test("an invalid link is still reported as invalid", async ({ page }) => {
  await page.goto("/verify-email?error=INVALID_TOKEN", { waitUntil: "networkidle" });

  await expect(page.getByRole("heading", { name: "Verification failed" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toHaveCount(0);
});

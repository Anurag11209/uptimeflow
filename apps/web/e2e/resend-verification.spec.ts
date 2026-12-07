import { expect, test, type Request } from "@playwright/test";

/**
 * The resend control on /sign-in.
 *
 * Before it existed, an account left unverified had no way out. Measured
 * against the real stack: signing in returned 403 and sent nothing; the
 * expired-link page advised "Sign in to request a fresh one", which did
 * nothing; signing up again reported "We sent a verification link" and sent
 * nothing; and completing a password reset left `emailVerified` false, so
 * sign-in rejected the new password too. Recovery required an operator.
 *
 * The API is stubbed here so the states can be driven exactly. The end-to-end
 * path against the real API is exercised separately.
 */

const SIGNIN = /\/api\/auth\/sign-in\/email$/;
const RESEND = /\/api\/auth\/send-verification-email$/;
const PASSWORD = "SyntheticTestPassword-DO-NOT-USE-4c71e8";
const ADDRESS = "stranded@example.test";

const resendButton = "button:has-text('Email me a new link')";

/** Sign in against a stubbed response, and return the resend requests seen. */
async function signInWith(
  page: import("@playwright/test").Page,
  signInStatus: number,
  resendStatus = 200,
) {
  const resendRequests: Request[] = [];
  page.on("request", (r) => {
    if (RESEND.test(r.url()) && r.method() === "POST") resendRequests.push(r);
  });

  await page.route(SIGNIN, (route) =>
    route.fulfill({
      status: signInStatus,
      contentType: "application/json",
      body: JSON.stringify(
        signInStatus === 403
          ? { message: "Email not verified", code: "EMAIL_NOT_VERIFIED" }
          : { message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" },
      ),
    }),
  );
  await page.route(RESEND, (route) =>
    route.fulfill({
      status: resendStatus,
      contentType: "application/json",
      body: JSON.stringify(resendStatus === 200 ? { status: true } : { message: "Too many requests" }),
    }),
  );

  await page.goto("/sign-in", { waitUntil: "networkidle" });
  await page.fill("#email", ADDRESS);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  return resendRequests;
}

test("offers a fresh link when the address is unverified, and sends exactly one", async ({ page }) => {
  const resendRequests = await signInWith(page, 403);

  await expect(page.getByText(/not verified yet/i)).toBeVisible();
  await expect(page.locator(resendButton)).toBeVisible();

  await page.click(resendButton);
  await expect(page.getByText(/We sent a new verification link/i)).toBeVisible();

  expect(resendRequests, "expected exactly one resend request").toHaveLength(1);

  // The address, and an ABSOLUTE callbackURL on the WEB origin. A relative one
  // resolves against the API origin instead: the account still verifies, but
  // the user lands on a raw JSON 404 from the API. That is the whole reason
  // this argument is passed explicitly.
  const body = JSON.parse(resendRequests[0]!.postData() ?? "{}");
  expect(body.email).toBe(ADDRESS);
  expect(body.callbackURL).toMatch(/^https?:\/\//);
  expect(body.callbackURL).toContain("/verify-email");
  expect(new URL(body.callbackURL).origin).toBe(new URL(page.url()).origin);

  // One send per request: the control goes away once it has been used, so a
  // second click cannot queue another mail.
  await expect(page.locator(resendButton)).toHaveCount(0);
});

test("does not offer it for a wrong password", async ({ page }) => {
  // The server returns 401 for a bad password and 403 only once the password
  // checks out — verified against the real API. Offering the control on a 401
  // would turn this form into a way to mail anyone whose address is registered,
  // and would confirm that an address exists.
  await signInWith(page, 401);

  // Regex, not an exact string: the page renders the server's own message when
  // it has one ("Invalid email or password", no full stop) and only falls back
  // to its own wording when it does not.
  await expect(page.getByText(/Invalid email or password/i)).toBeVisible();
  await expect(page.locator(resendButton)).toHaveCount(0);
  await expect(page.getByText(/not verified yet/i)).toHaveCount(0);
});

test("says what happened when the resend is rate limited", async ({ page }) => {
  await signInWith(page, 403, 429);

  await page.click(resendButton);
  await expect(page.getByText(/Too many attempts/i)).toBeVisible();
  // Still offered, because the user has not had their link yet.
  await expect(page.locator(resendButton)).toBeVisible();
  await expect(page.getByText(/We sent a new verification link/i)).toHaveCount(0);
});

test("drops the offer when the address is edited", async ({ page }) => {
  await signInWith(page, 403);
  await expect(page.locator(resendButton)).toBeVisible();

  // The link would go to whatever is in the field, so the offer must not
  // survive a change of address.
  await page.fill("#email", "someone-else@example.test");
  await expect(page.locator(resendButton)).toHaveCount(0);
  await expect(page.getByText(/not verified yet/i)).toHaveCount(0);
});

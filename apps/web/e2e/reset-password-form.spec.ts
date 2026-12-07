import { expect, test, type Request } from "@playwright/test";

/**
 * The reset-password form, in a browser that enforces the CSP.
 *
 * This form was the worst of the set. With no `method`/`action` the HTML default
 * is GET to the CURRENT url — and this page's url carries `?token=<reset
 * token>`, so one unhydrated submit became
 * `GET /reset-password?password=…&confirmPassword=…`: the new password in the
 * address bar, history and the access log. The token was dropped from the query
 * at the same time, so the page then told the user their link was invalid.
 *
 * The API is stubbed. What is under test is the page.
 */

const RESET_ENDPOINT = /\/api\/auth\/reset-password/;
// Synthetic, and distinctive so the leak assertions can search for it.
const SYNTHETIC_PASSWORD = "SyntheticTestPassword-DO-NOT-USE-7b21d4";
// Shaped like a real token so a leak would be visible, but not one.
const SYNTHETIC_TOKEN = "SyntheticResetToken-DO-NOT-USE-e40c9a";

test.describe("with JavaScript disabled", () => {
  test.use({ javaScriptEnabled: false });

  test("a submit reaches the fallback and leaks neither password nor token", async ({ page }) => {
    const urls: string[] = [];
    const navigations: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) navigations.push(f.url());
    });

    await page.goto(`/reset-password?token=${SYNTHETIC_TOKEN}`, { waitUntil: "load" });

    await page.fill("#password", SYNTHETIC_PASSWORD);
    await page.fill("#confirm", SYNTHETIC_PASSWORD);
    await page.click("button[type=submit]");
    // A plain wait, NOT waitForURL(/js=required/): before the fix the native
    // GET navigates straight to ?password=… , and waiting for a url that will
    // never arrive would report a timeout instead of the leak. The leak
    // assertions below run first and name what leaked.
    await page.waitForTimeout(3000);

    const leakedUrls = urls.filter(
      (u) => u.includes(SYNTHETIC_PASSWORD) || /[?&](password|confirmPassword)=/.test(u),
    );
    expect(leakedUrls, `password appeared in a request URL: ${leakedUrls.join(", ")}`).toEqual([]);

    const leakedNavs = navigations.filter((u) => u.includes(SYNTHETIC_PASSWORD));
    expect(leakedNavs, `password appeared in a history entry: ${leakedNavs.join(", ")}`).toEqual([]);

    // The submit went to the fallback route, as a POST, and landed back on the
    // form with an explanation.
    expect(urls.some((u) => u.includes("/reset-password/unsupported"))).toBe(true);
    expect(page.url()).toContain("js=required");

    // The token is not carried onward: it reaches the page once, in the link the
    // user clicked, and the redirect back drops it rather than writing it into
    // another request line.
    expect(urls.filter((u) => u.includes(SYNTHETIC_TOKEN))).toHaveLength(1);
    expect(page.url()).not.toContain(SYNTHETIC_TOKEN);
  });

  test("serves a real, submittable form and warns before anything is typed", async ({ page }) => {
    // Kept apart from the leak test above so that test fails on the leak it is
    // named for, rather than on this precondition.
    await page.goto(`/reset-password?token=${SYNTHETIC_TOKEN}`, { waitUntil: "load" });

    // The form is genuinely served without JavaScript — unlike the settings
    // pages, whose forms sit behind a client-side session — so this is a leak a
    // real user could hit, not a theoretical one.
    await expect(page.locator("form")).toHaveCount(1);
    await expect(page.locator("#password")).toBeVisible();
    await expect(page.locator("noscript")).toHaveCount(1);
  });

  test("says nothing happened, and does not blame the link", async ({ page }) => {
    await page.goto(`/reset-password?token=${SYNTHETIC_TOKEN}`, { waitUntil: "load" });
    await page.fill("#password", SYNTHETIC_PASSWORD);
    await page.fill("#confirm", SYNTHETIC_PASSWORD);
    await page.click("button[type=submit]");
    await page.waitForTimeout(3000);

    await expect(page.getByText("Password not changed")).toBeVisible();
    await expect(page.getByText(/Nothing was sent and nothing has changed/i)).toBeVisible();
    // A way forward: the emailed link is still valid for the rest of its hour,
    // and a fresh one is a click away.
    await expect(page.getByRole("link", { name: /Request a new link/i })).toBeVisible();

    // The bug this ordering closes: the fallback drops the token, so falling
    // through to the `!token` branch would accuse the user's perfectly good
    // link of being invalid.
    await expect(page.getByText(/Link invalid/i)).toHaveCount(0);
    await expect(page.getByText(/token rejected/i)).toHaveCount(0);
  });
});

test("with JavaScript, one submit sends exactly one reset request", async ({ page }) => {
  const resetPosts: Request[] = [];
  const urls: string[] = [];
  page.on("request", (r) => {
    urls.push(r.url());
    if (RESET_ENDPOINT.test(r.url()) && r.method() === "POST") resetPosts.push(r);
  });
  await page.route(RESET_ENDPOINT, (route) =>
    route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ message: "Invalid token" }),
    }),
  );

  await page.goto(`/reset-password?token=${SYNTHETIC_TOKEN}`, { waitUntil: "networkidle" });
  await page.fill("#password", SYNTHETIC_PASSWORD);
  await page.fill("#confirm", SYNTHETIC_PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForTimeout(2500);

  expect(resetPosts).toHaveLength(1);
  // Hydrated, onSubmit calls preventDefault, so the fallback is never used.
  expect(urls.some((u) => u.includes("/unsupported"))).toBe(false);
  expect(urls.filter((u) => u.includes(SYNTHETIC_PASSWORD))).toEqual([]);
  // The password travelled in the body.
  expect(resetPosts[0]!.postData() ?? "").toContain(SYNTHETIC_PASSWORD);
});

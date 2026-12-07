import { expect, test, type Request } from "@playwright/test";

/**
 * The signup form, in a browser that enforces the CSP.
 *
 * On main this spec fails at the first assertion: /sign-up was prerendered at
 * build time, so its HTML carried no nonce, the browser blocked Next's inline
 * scripts, React hydrated against a missing RSC payload and threw the
 * server-rendered form away. Nothing was typeable and a click produced a
 * native GET — zero signup POSTs — with the password in the query string.
 *
 * The API is stubbed. What is under test is the page: that it hydrates under
 * the real policy, and that one click sends exactly one signup request.
 */

const SIGNUP_ENDPOINT = /\/api\/auth\/sign-up\/email$/;
// Synthetic, and distinctive so the leak assertions can search for it.
const SYNTHETIC_PASSWORD = "SyntheticTestPassword-DO-NOT-USE-9f3a2b";

test("hydrates under the production CSP and sends exactly one signup POST", async ({ page }) => {
  const cspViolations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  });

  const signupPosts: Request[] = [];
  const allUrls: string[] = [];
  page.on("request", (r) => {
    allUrls.push(r.url());
    if (SIGNUP_ENDPOINT.test(r.url()) && r.method() === "POST") signupPosts.push(r);
  });

  await page.route(SIGNUP_ENDPOINT, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: null, user: { id: "stub", email: "probe@example.test" } }),
    }),
  );

  await page.goto("/sign-up", { waitUntil: "networkidle" });

  // Hydration. On main the inputs are served and then removed, so this is the
  // assertion that catches the regression first.
  await expect(page.locator("#name")).toBeEditable();
  expect(cspViolations, `CSP blocked ${cspViolations.length} script(s)`).toHaveLength(0);

  await page.fill("#name", "Browser Probe");
  await page.fill("#email", "probe@example.test");
  await page.fill("#password", SYNTHETIC_PASSWORD);
  await page.click("button[type=submit]");

  // The success panel only renders from React state, so reaching it proves the
  // client handler ran rather than the browser having navigated.
  await expect(page.getByText("Check your inbox")).toBeVisible();

  // One click, one request: not zero (never hydrated) and not two (native
  // submit racing the handler).
  expect(signupPosts, "expected exactly one signup POST").toHaveLength(1);

  // The password must never appear in a URL, whatever path the submit took.
  const leaked = allUrls.filter((u) => u.includes(SYNTHETIC_PASSWORD) || u.includes("password="));
  expect(leaked, "password appeared in a request URL").toHaveLength(0);
  expect(page.url()).not.toContain("password");
});

test("a submit with JavaScript disabled posts, and says so, instead of leaking", async ({ browser }) => {
  // Exactly the state before hydration finishes: no submit handler attached.
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();

  const urls: string[] = [];
  const navigations: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) navigations.push(f.url());
  });

  await page.goto("/sign-up", { waitUntil: "load" });
  await page.fill("#name", "No JS Probe");
  await page.fill("#email", "nojs@example.test");
  await page.fill("#password", SYNTHETIC_PASSWORD);
  await page.click("button[type=submit]");
  // A fixed settle rather than waitForURL, so the assertions below are what
  // fail when this regresses. Waiting for the redirect first would time out and
  // report "navigation never happened", which is true but buries the reason.
  await page.waitForTimeout(3000);

  // The three places the password reached when the form had no method/action.
  const inUrls = urls.filter((u) => u.includes(SYNTHETIC_PASSWORD) || u.includes("password="));
  const inHistory = navigations.filter(
    (u) => u.includes(SYNTHETIC_PASSWORD) || u.includes("password="),
  );
  expect(inUrls, "password appeared in a request URL").toHaveLength(0);
  expect(inHistory, "password appeared in a history entry").toHaveLength(0);

  // It must have gone as a POST body instead.
  expect(
    urls.some((u) => u.includes("/sign-up/unsupported")),
    "expected the submit to post to the no-JS fallback",
  ).toBe(true);
  expect(page.url()).toContain("js=required");

  // And the user is told, rather than left on a page that looks like it worked.
  await expect(page.getByText(/could not create your account/i)).toBeVisible();
  await expect(page.getByText("Check your inbox")).toBeHidden();

  await context.close();
});

import { expect, test, type Request } from "@playwright/test";

/**
 * The sign-in form, in a browser that enforces the CSP.
 *
 * Sign-in had the same two faults as signup: /sign-in was prerendered, so its
 * HTML carried no CSP nonce and React discarded the server-rendered form; and
 * the form declared neither `method` nor `action`, so an unhydrated submit
 * became `GET /sign-in?email=…&password=…` — the password of an existing
 * account, in the address bar, history and the access log.
 *
 * The API is stubbed. What is under test is the page: that it hydrates under
 * the real policy, that one click sends exactly one sign-in request, and that
 * the credentials travel in the body rather than the URL.
 */

const SIGNIN_ENDPOINT = /\/api\/auth\/sign-in\/email$/;
// Synthetic, and distinctive so the leak assertions can search for it.
const SYNTHETIC_PASSWORD = "SyntheticTestPassword-DO-NOT-USE-4c71e8";

test("hydrates under the production CSP and sends exactly one sign-in POST", async ({ page }) => {
  const cspViolations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  });

  const signInPosts: Request[] = [];
  const allUrls: string[] = [];
  page.on("request", (r) => {
    allUrls.push(r.url());
    if (SIGNIN_ENDPOINT.test(r.url()) && r.method() === "POST") signInPosts.push(r);
  });

  // 401 rather than a session: the rendered error is proof the client handler
  // ran and set React state, with no need to fake a signed-in session.
  await page.route(SIGNIN_ENDPOINT, (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ message: "Invalid email or password." }),
    }),
  );

  await page.goto("/sign-in", { waitUntil: "networkidle" });

  // Hydration. Before the fix the inputs were served and then removed, so this
  // is the assertion that catches that regression first.
  await expect(page.locator("#email")).toBeEditable();
  expect(cspViolations, `CSP blocked ${cspViolations.length} script(s)`).toHaveLength(0);

  await page.fill("#email", "probe@example.test");
  await page.fill("#password", SYNTHETIC_PASSWORD);
  await page.click("button[type=submit]");

  await expect(page.getByText("Invalid email or password.")).toBeVisible();

  // One click, one request: not zero (never hydrated) and not two (native
  // submit racing the handler).
  expect(signInPosts, "expected exactly one sign-in POST").toHaveLength(1);

  // The credential must travel in the body, and nowhere else.
  expect(signInPosts[0]!.postData() ?? "").toContain(SYNTHETIC_PASSWORD);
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

  await page.goto("/sign-in", { waitUntil: "load" });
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
    urls.some((u) => u.includes("/sign-in/unsupported")),
    "expected the submit to post to the no-JS fallback",
  ).toBe(true);
  expect(page.url()).toContain("js=required");

  // And the user is told, rather than left on a page that looks like it worked.
  await expect(page.getByText(/could not sign you in/i)).toBeVisible();

  await context.close();
});

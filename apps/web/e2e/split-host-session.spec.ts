import { expect, test, type Page } from "@playwright/test";
import { SIGN_IN_NOTICES } from "../lib/session-handoff";
import { ACCOUNT, ORG, SESSION_COOKIE, startSplitHost, type SplitHost } from "./support/split-host";
import { API_HOST, API_ORIGIN, APP_ORIGIN } from "./support/split-host-hosts";

/**
 * Signing in when the web app and the API are on different hostnames.
 *
 * On staging (2026-12-16) a correct password was accepted by the API, which set
 * the session cookie on api.staging.uptimeflow.in. The web host's middleware
 * then looked for that cookie on app.staging.uptimeflow.in — where the browser
 * never sends it — and redirected /dashboard back to /sign-in, and the sign-in
 * button kept spinning. Locally nothing showed it: web and API both ran on
 * `localhost`, which shares cookies across ports.
 *
 * These specs run the real production web build behind TLS on one hostname and
 * a fake API on another (support/split-host.ts), and let the browser decide
 * where the cookie goes.
 */

test.use({ baseURL: APP_ORIGIN, ignoreHTTPSErrors: true });

let env: SplitHost;
test.beforeAll(async () => {
  env = await startSplitHost();
});
test.afterAll(async () => {
  await env?.close();
});
test.beforeEach(() => env.reset());

async function signIn(page: Page) {
  await page.goto("/sign-in", { waitUntil: "networkidle" });
  await expect(page.locator("#email")).toBeEditable();
  await page.fill("#email", ACCOUNT.email);
  await page.fill("#password", ACCOUNT.password);
  await page.click("button[type=submit]");
}

/** The button is back: enabled, and not drawing its spinner. */
async function expectFormUsable(page: Page) {
  const submit = page.locator("button[type=submit]");
  await expect(submit).toBeEnabled();
  await expect(submit.locator(".animate-spin")).toHaveCount(0);
  await expect(page.locator("#email")).toBeEditable();
}

const notice = (page: Page) => page.getByTestId("sign-in-notice");

test("a signed-in user reaches the dashboard, and the session cookie stays on the API host", async ({
  page,
  context,
}) => {
  await signIn(page);

  await expect(page).toHaveURL(`${APP_ORIGIN}/dashboard`);
  await expect(page.getByText(ACCOUNT.email).first()).toBeVisible();
  await expect(page.getByText(ORG.name).first()).toBeVisible();

  // Where the cookie lives: on the API host only, exactly as Better Auth sets it.
  const apiCookie = (await context.cookies(API_ORIGIN)).find((c) => c.name === SESSION_COOKIE);
  expect(apiCookie, "session cookie missing on the API host").toBeDefined();
  expect(apiCookie!.domain).toBe(API_HOST); // host-only: no leading dot, no parent domain
  expect(apiCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" });
  expect((await context.cookies(APP_ORIGIN)).map((c) => c.name)).not.toContain(SESSION_COOKIE);
  const reachedWebHost = env.app.requests.filter((r) => r.cookieNames.includes(SESSION_COOKIE));
  expect(reachedWebHost, "the session cookie reached the web host").toHaveLength(0);

  // Dashboard data came from the API, authorized by that cookie — and nothing
  // was served without it.
  const served = env.api.requests.filter((r) => r.path.startsWith("/v1/") && r.status === 200);
  expect(served.map((r) => r.path)).toEqual(
    expect.arrayContaining(["/v1/me", `/v1/organizations/${ORG.id}/overview`]),
  );
  expect(served.every((r) => r.withSession)).toBe(true);
});

test("a signed-out visitor to the dashboard is sent to sign in, and gets no dashboard data", async ({
  page,
}) => {
  await page.goto("/dashboard");

  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in?reason=signed-out`);
  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["signed-out"].text);
  await expectFormUsable(page);

  const served = env.api.requests.filter((r) => r.path.startsWith("/v1/") && r.status === 200);
  expect(served, "dashboard data was served to a signed-out visitor").toHaveLength(0);
});

test("a signed-out deep link into the dashboard is sent to sign in too", async ({ page }) => {
  await page.goto("/dashboard/settings/profile");
  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in?reason=signed-out`);
  await expectFormUsable(page);
});

test("the spinner clears, with an explanation, when the session cannot be loaded after sign-in", async ({
  page,
}) => {
  env.api.behaviour.getSession = "unavailable";
  await signIn(page);

  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["session-unavailable"].text);
  await expectFormUsable(page);
  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in`);
});

test("the spinner clears, with an explanation, when the browser does not keep the session", async ({
  page,
}) => {
  env.api.behaviour.setCookie = false;
  await signIn(page);

  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["session-not-kept"].text);
  await expectFormUsable(page);
  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in`);
});

test("navigation that comes back to sign-in explains instead of spinning: dashboard finds no session", async ({
  page,
}) => {
  // The sign-in page's own check passes; the dashboard's does not.
  env.api.behaviour.getSession = "forget-after-first";
  await signIn(page);

  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in?reason=signed-out`);
  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["session-not-kept"].text);
  await expectFormUsable(page);
});

test("navigation that comes back to sign-in explains instead of spinning: dashboard cannot check the session", async ({
  page,
}) => {
  env.api.behaviour.getSession = "fail-after-first";
  await signIn(page);

  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in?reason=session-unavailable`);
  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["session-unavailable"].text);
  await expectFormUsable(page);
});

test("navigation that comes back to sign-in explains instead of spinning: the web edge redirects", async ({
  page,
}) => {
  // What staging did: /dashboard answered with a redirect to /sign-in before
  // any page code ran. Whatever sends the browser back, the form must recover.
  env.app.bounceDashboard = true;
  await signIn(page);

  await expect(page).toHaveURL(`${APP_ORIGIN}/sign-in`);
  await expect(notice(page)).toHaveText(SIGN_IN_NOTICES["session-not-kept"].text);
  await expectFormUsable(page);
});

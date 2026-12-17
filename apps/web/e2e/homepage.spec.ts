import { expect, test, type Page } from "@playwright/test";

/**
 * The homepage, built from the approved prototype, in a production build under
 * the real CSP.
 *
 *  - Header: the prototype's navigation with Pricing kept on the page, and two
 *    Light/Dark buttons at the top right. The page follows the system setting
 *    until one is pressed; pressing one switches in place once hydrated, and
 *    without JS POSTs to /theme. Dropdowns and the mobile menu are <details>,
 *    so they open without JS; once hydrated they also close on a link, Escape
 *    and a click elsewhere.
 *  - Hero: one sample incident in three views — Monitoring, Incident timeline
 *    and Public status page — picked by click, tap or keyboard.
 *  - Regions: the fixed indicator says it is a sample.
 *
 * `next dev` cannot show any of the hydrated behaviour: the CSP blocks the dev
 * runtime's eval, so nothing hydrates there.
 */

const root = (page: Page) => page.locator("[data-theme-root]");
const tourBackground = (page: Page) =>
  page.locator(".uf-tour").evaluate((el) => getComputedStyle(el).backgroundColor);
const LIGHT_TOUR = "rgb(252, 252, 253)";
const DARK_TOUR = "rgb(16, 16, 25)";

const VIEWS = [
  { tab: "Monitoring", panel: "#view-monitors", heading: "Monitoring overview" },
  { tab: "Incident timeline", panel: "#view-incident", heading: "Incident timeline" },
  { tab: "Status page", panel: "#view-status", heading: "Public status page" },
] as const;
type View = (typeof VIEWS)[number];

/**
 * The page is server-rendered, so its markup is on screen before React
 * attaches. Wait until React owns the element — it marks each node it hydrates
 * with a `__reactProps$…` key — before asserting hydrated behaviour.
 */
async function waitForHydration(page: Page, selector: string) {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps"));
  }, selector);
}
const hydrated = (page: Page) => waitForHydration(page, ".uf-tabs [role=tab]");

async function trackCspViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      (window as unknown as { __csp: string[] }).__csp.push(
        `${e.violatedDirective} ${e.blockedURI || "inline"}`,
      ),
    );
  });
  return () => page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
}

async function expectSelected(page: Page, view: View) {
  await expect(page.getByRole("tab", { name: view.tab, exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  for (const other of VIEWS) {
    const panel = page.locator(other.panel);
    if (other === view) await expect(panel).toBeVisible();
    else await expect(panel).toBeHidden();
  }
  await expect(
    page.locator(view.panel).getByRole("heading", { name: view.heading, exact: true }),
  ).toBeVisible();
  await expect(page.locator(".uf-screen").getByText("Sample workspace")).toBeVisible();
}

test("shows the approved headline and navigation, with no CSP violations", async ({ page }) => {
  const violations = await trackCspViolations(page);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/");
  await hydrated(page);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("From alert to all clear.");
  await expect(page.locator("h1 em")).toHaveText("all clear.");
  const start = page.getByRole("link", { name: "Start monitoring", exact: true });
  await expect(start).toHaveCount(1);
  await expect(start).toHaveAttribute("href", "/sign-up");

  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await expect(nav.getByRole("link", { name: "Pricing" })).toHaveAttribute("href", "#pricing");
  await expect(page.locator("#pricing")).toBeAttached();
  const theme = page.getByRole("group", { name: "Color theme" });
  await expect(theme.getByRole("button", { name: "Light mode" })).toBeVisible();
  await expect(theme.getByRole("button", { name: "Dark mode" })).toBeVisible();

  expect(await violations()).toEqual([]);
  expect(errors).toEqual([]);
});

test("labels the fixed region indicator as a sample, on desktop and mobile", async ({ page }) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const indicator = page.locator("#regions p", { hasText: "Sample status" });
    await expect(indicator).toHaveText("Sample status · All probe regions operational");
    await expect(indicator).toBeVisible();
  }
});

test.describe("theme", () => {
  test("follows the system setting until the visitor chooses", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await hydrated(page);
    await expect(root(page)).toHaveAttribute("data-theme", "system");
    await expect(page.getByRole("button", { name: "Light mode" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect.poll(() => tourBackground(page)).toBe(LIGHT_TOUR);

    // The system flips while the page is open: the page and the buttons follow.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.getByRole("button", { name: "Dark mode" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect.poll(() => tourBackground(page)).toBe(DARK_TOUR);
  });

  test("a choice applies in place, outranks the system and survives a reload", async ({
    page,
    context,
  }) => {
    const formPosts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/theme") formPosts.push(r.url());
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await hydrated(page);

    await page.getByRole("button", { name: "Dark mode" }).click();
    await expect(root(page)).toHaveAttribute("data-theme", "dark");
    await expect(page.getByRole("button", { name: "Dark mode" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByRole("button", { name: "Light mode" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect.poll(() => tourBackground(page)).toBe(DARK_TOUR);
    expect(formPosts, "a hydrated button fell back to the form").toEqual([]);
    expect((await context.cookies()).find((c) => c.name === "uf-theme")?.value).toBe("dark");

    // Still light in the system, still dark on the page.
    await page.reload();
    await expect(root(page)).toHaveAttribute("data-theme", "dark");
    await expect.poll(() => tourBackground(page)).toBe(DARK_TOUR);
  });
});

test.describe("demo views", () => {
  test("switch by click, and every view keeps the Sample workspace label", async ({ page }) => {
    await page.goto("/");
    await hydrated(page);
    await expectSelected(page, VIEWS[0]);
    for (const view of [VIEWS[1], VIEWS[2], VIEWS[0]]) {
      await page.getByRole("tab", { name: view.tab, exact: true }).click();
      await expectSelected(page, view);
    }
  });

  test("switch by keyboard: arrows wrap, Home and End jump", async ({ page }) => {
    await page.goto("/");
    await hydrated(page);
    const tab = (view: View) => page.getByRole("tab", { name: view.tab, exact: true });

    await tab(VIEWS[0]).focus();
    for (const [key, view] of [
      ["ArrowRight", VIEWS[1]],
      ["ArrowRight", VIEWS[2]],
      ["ArrowRight", VIEWS[0]],
      ["ArrowLeft", VIEWS[2]],
      ["Home", VIEWS[0]],
      ["End", VIEWS[2]],
    ] as const) {
      await page.keyboard.press(key);
      await expectSelected(page, view);
      await expect(tab(view)).toBeFocused();
    }
    // Only the selected tab is in the Tab order, and its view is one step back.
    await expect(page.locator(".uf-tabs [tabindex='0']")).toHaveCount(1);
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator(VIEWS[2].panel)).toBeFocused();
  });

  test("tell one incident the same way in every view", async ({ page }) => {
    await page.goto("/");
    await hydrated(page);
    const monitoring = page.locator("#view-monitors");
    await expect(monitoring).toContainText("3 / 3");
    await expect(monitoring).toContainText("99.81%");
    await expect(monitoring).toContainText("1 resolved");
    await expect(monitoring).toContainText("All three monitors are back online");

    await page.getByRole("tab", { name: "Incident timeline" }).click();
    const steps = page.locator("#view-incident li");
    await expect(steps.locator("time")).toHaveText(["10:12", "10:15", "10:20"]);
    await expect(steps.nth(0)).toContainText("Outage detected");
    await expect(steps.nth(1)).toContainText("acknowledged");
    await expect(steps.nth(2)).toContainText("after 8 minutes");

    await page.getByRole("tab", { name: "Status page" }).click();
    const status = page.locator("#view-status");
    await expect(status).toContainText("Latest update at 10:20 UTC");
    await expect(status).toContainText("Resolved · Public API");
    await expect(status).toContainText("after an 8-minute interruption");
  });

  test.describe("on a touch screen", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("switch by tap", async ({ page }) => {
      await page.goto("/");
      await hydrated(page);
      for (const view of [VIEWS[1], VIEWS[2], VIEWS[0]]) {
        await page.getByRole("tab", { name: view.tab, exact: true }).tap();
        await expectSelected(page, view);
      }
    });

    test("a menu link below an expanded group still works by tap", async ({ page }) => {
      await page.goto("/");
      await waitForHydration(page, ".uf-header");
      const menu = page.locator("details.uf-menu-wrap");
      const sheet = page.getByRole("navigation", { name: "Main navigation" });
      await page.locator("summary.uf-menu").tap();
      await sheet.getByText("Platform", { exact: true }).tap();
      await expect(sheet.getByRole("link", { name: "Incident management" })).toBeVisible();
      await sheet.getByRole("link", { name: "Pricing" }).tap();
      await expect(page).toHaveURL(/#pricing$/);
      await expect(menu).not.toHaveAttribute("open");
    });
  });
});

test.describe("navigation", () => {
  test("dropdowns open one at a time and close on Escape or a click elsewhere", async ({
    page,
  }) => {
    await page.goto("/");
    await waitForHydration(page, ".uf-header");
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    const group = (label: string) =>
      nav.locator("details", { has: page.locator("summary", { hasText: label }) });

    await nav.getByText("Platform", { exact: true }).click();
    await expect(nav.getByRole("link", { name: "Uptime monitoring" })).toBeVisible();
    await nav.getByText("Resources", { exact: true }).click();
    await expect(nav.getByRole("link", { name: "API reference" })).toBeVisible();
    await expect(group("Platform")).not.toHaveAttribute("open");

    await page.keyboard.press("Escape");
    await expect(group("Resources")).not.toHaveAttribute("open");
    await expect(group("Resources").locator("summary")).toBeFocused();

    await nav.getByText("Platform", { exact: true }).click();
    await expect(group("Platform")).toHaveAttribute("open", "");
    await page.getByRole("heading", { level: 1 }).click();
    await expect(group("Platform")).not.toHaveAttribute("open");
  });

  test("the mobile menu closes on a link, on Escape and on a tap outside", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await waitForHydration(page, ".uf-header");
    const menu = page.locator("details.uf-menu-wrap");
    const button = page.locator("summary.uf-menu");
    const sheet = page.getByRole("navigation", { name: "Main navigation" });

    await expect(page.locator(".uf-nav")).toBeHidden();
    await button.click();
    await expect(menu).toHaveAttribute("open", "");
    await sheet.getByText("Platform", { exact: true }).click();
    await expect(sheet.getByRole("link", { name: "Incident management" })).toBeVisible();
    await sheet.getByRole("link", { name: "Pricing" }).click();
    await expect(page).toHaveURL(/#pricing$/);
    await expect(menu).not.toHaveAttribute("open");

    await button.click();
    await expect(menu).toHaveAttribute("open", "");
    await page.keyboard.press("Escape");
    await expect(menu).not.toHaveAttribute("open");
    await expect(button).toBeFocused();

    await button.click();
    await expect(menu).toHaveAttribute("open", "");
    // Tap the page's side margin just below the open sheet: nothing there to activate.
    const below = await page
      .locator(".uf-sheet")
      .evaluate((el) => el.getBoundingClientRect().bottom + 30);
    await page.mouse.click(6, below);
    await expect(menu).not.toHaveAttribute("open");
  });
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("follows the system, and Light posts to /theme and comes back light", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await expect(root(page)).toHaveAttribute("data-theme", "system");
    await expect.poll(() => tourBackground(page)).toBe(DARK_TOUR);
    // No aria-pressed before hydration, so CSS marks the system's theme.
    const background = (name: string) =>
      page.getByRole("button", { name }).evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(await background("Dark mode")).toBe("rgb(65, 65, 84)");
    expect(await background("Light mode")).toBe("rgba(0, 0, 0, 0)");

    await page.getByRole("button", { name: "Light mode" }).click();
    await expect(root(page)).toHaveAttribute("data-theme", "light");
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.getByRole("button", { name: "Light mode" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect.poll(() => tourBackground(page)).toBe(LIGHT_TOUR);
  });

  test("the mobile menu and its groups still open", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.locator("summary.uf-menu").click();
    const sheet = page.getByRole("navigation", { name: "Main navigation" });
    await expect(sheet.getByRole("link", { name: "Pricing" })).toBeVisible();
    await sheet.getByText("Resources", { exact: true }).click();
    await expect(sheet.getByRole("link", { name: "API reference" })).toBeVisible();
  });
});

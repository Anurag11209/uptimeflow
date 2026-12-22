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
 *    and a click elsewhere. Every destination is public: product links open
 *    the demo on their view (`/?view=<id>#demo`), Integrations the alerts
 *    section. The full row fits from the 69rem breakpoint up, and in-page
 *    jumps stop below the sticky header.
 *  - Hero: one sample incident in three views — Monitoring, Incident timeline
 *    and Public status page — picked by click, tap, keyboard or link.
 *  - Below the tour: regions, alerts and status pages, pricing, FAQ and a
 *    last "Start monitoring", then the footer. Every sample figure is
 *    labelled; the copy names only channels the product can deliver and
 *    promises no email it does not send; every link goes somewhere that
 *    exists; nothing scrolls sideways from 320 px up.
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

const REPO = "https://github.com/uptime-flow/uptimeflow";

/** The header's links to the product, each opening the demo on its view. */
const PRODUCT_LINKS = [
  { group: "Platform", label: "Uptime monitoring", href: "/?view=monitors#demo", view: VIEWS[0] },
  { group: "Platform", label: "Incident management", href: "/?view=incident#demo", view: VIEWS[1] },
  { group: "Platform", label: "Status pages", href: "/?view=status#demo", view: VIEWS[2] },
  { group: null, label: "Incidents", href: "/?view=incident#demo", view: VIEWS[1] },
  { group: null, label: "Status pages", href: "/?view=status#demo", view: VIEWS[2] },
] as const;

/** How far below the sticky header an element's top sits, in px (negative: under it). */
const belowHeader = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const header = document.querySelector(".uf-header")!.getBoundingClientRect().bottom;
    return Math.round(document.querySelector(sel)!.getBoundingClientRect().top - header);
  }, selector);

/** How far a section's 1px top rule reaches below the sticky header, in px (≤ 0: hidden under it). */
const ruleOverhang = (page: Page, section: string) =>
  page.evaluate((sel) => {
    const header = document.querySelector(".uf-header")!.getBoundingClientRect().bottom;
    const wrap = document.querySelector(`${sel} > .uf-wrap`)!;
    const top = wrap.getBoundingClientRect().top;
    return top + parseFloat(getComputedStyle(wrap).borderTopWidth) - header;
  }, section);

/** Presses Tab until the header control with this text has focus. */
async function tabTo(page: Page, name: string) {
  for (let presses = 0; presses < 20; presses++) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el?.closest(".uf-header") ? (el.textContent ?? "").trim() : null;
    });
    if (focused === name) return;
  }
  throw new Error(`Tab never reached "${name}" in the header`);
}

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
  // The hero has one call to action; the page's last section repeats it.
  const start = page
    .locator("#product-tour")
    .getByRole("link", { name: "Start monitoring", exact: true });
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

  test("reaches every section down to the footer", async ({ page }) => {
    const backgrounds = () =>
      page.evaluate(() =>
        [".uf-tour", ".uf-lower", ".uf-plan", ".uf-footer"].map(
          (selector) => getComputedStyle(document.querySelector(selector)!).backgroundColor,
        ),
      );
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await hydrated(page);
    await expect
      .poll(backgrounds)
      .toEqual([LIGHT_TOUR, LIGHT_TOUR, "rgb(255, 255, 255)", "rgb(246, 246, 248)"]);

    await page.getByRole("button", { name: "Dark mode" }).click();
    await expect
      .poll(backgrounds)
      .toEqual([DARK_TOUR, DARK_TOUR, "rgb(22, 22, 33)", "rgb(23, 22, 32)"]);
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

    test("a FAQ answer opens and closes by tap", async ({ page }) => {
      await page.goto("/");
      const item = page.locator("#faq details").first();
      await item.locator("summary").tap();
      await expect(item).toHaveAttribute("open", "");
      await expect(item.locator("p")).toBeVisible();
      await item.locator("summary").tap();
      await expect(item).not.toHaveAttribute("open");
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

    test("the menu's product links open their demo view, clear of the header", async ({ page }) => {
      for (const link of [PRODUCT_LINKS[1], PRODUCT_LINKS[4]]) {
        await page.goto("/");
        await waitForHydration(page, ".uf-header");
        await page.locator("summary.uf-menu").tap();
        const sheet = page.locator(".uf-sheet");
        if (link.group) await sheet.getByText(link.group, { exact: true }).tap();
        await sheet.getByRole("link", { name: link.label, exact: true }).tap();
        await page.waitForURL((url) => url.pathname + url.search + url.hash === link.href);
        await expectSelected(page, link.view);
        await expect.poll(() => belowHeader(page, "#demo"), link.label).toBeGreaterThanOrEqual(0);
        await expect(page.locator(".uf-screen .uf-sample")).toBeInViewport();
        await expect(page.locator("details.uf-menu-wrap")).not.toHaveAttribute("open");
      }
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

  test("every destination is public, so none sends a signed-out visitor to sign in", async ({
    page,
  }) => {
    await page.goto("/");
    const hrefs = (selector: string) =>
      page
        .locator(selector)
        .evaluateAll((as) =>
          as.map((a) => [(a.textContent ?? "").trim(), a.getAttribute("href") ?? ""]),
        );
    const NAV_LINKS: [label: string, href: string][] = [
      ["Uptime monitoring", "/?view=monitors#demo"],
      ["Incident management", "/?view=incident#demo"],
      ["Status pages", "/?view=status#demo"],
      ["Documentation", `${REPO}/tree/main/docs`],
      ["Pricing", "#pricing"],
      ["Incidents", "/?view=incident#demo"],
      ["Integrations", "#alerts"],
      ["API reference", `${REPO}/blob/main/docs/openapi.yaml`],
      ["Deployment guide", `${REPO}/blob/main/docs/deployment.md`],
      ["Security overview", `${REPO}/blob/main/docs/security.md`],
      ["Status pages", "/?view=status#demo"],
    ];
    expect(await hrefs(".uf-nav a")).toEqual(NAV_LINKS);
    // The menu holds the same destinations, then Sign in.
    expect(await hrefs(".uf-sheet a")).toEqual([...NAV_LINKS, ["Sign in", "/sign-in"]]);
    await expect(page.locator(".uf-account > .uf-signin")).toHaveAttribute("href", "/sign-in");
    await expect(page.locator(".uf-account > .uf-signup")).toHaveAttribute("href", "/sign-up");

    for (const [label, href] of NAV_LINKS) {
      expect(href, label).not.toMatch(/^\/dashboard/);
      if (href.startsWith("#")) {
        await expect(page.locator(href), label).toHaveCount(1);
      } else if (href.startsWith("/")) {
        const response = await page.request.get(href);
        expect(response.status(), label).toBe(200);
        expect(new URL(response.url()).pathname, label).toBe("/");
      }
    }
  });

  test("a product link opens its demo view from the keyboard, clear of the header", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const link of PRODUCT_LINKS) {
      const name = `${link.group ? `${link.group} › ` : ""}${link.label}`;
      await page.goto("/");
      await waitForHydration(page, ".uf-header");
      await page.locator(".uf-header .uf-brand").focus();
      if (link.group) {
        await tabTo(page, link.group);
        await page.keyboard.press("Enter");
      }
      await tabTo(page, link.label);
      await page.keyboard.press("Enter");
      await page.waitForURL((url) => url.pathname + url.search + url.hash === link.href);
      await expectSelected(page, link.view);
      await expect.poll(() => belowHeader(page, "#demo"), name).toBeGreaterThanOrEqual(0);
      await expect(page.locator(".uf-screen .uf-sample"), name).toBeInViewport();
    }
  });

  test("Integrations goes to the alerts section, clear of the header", async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      await waitForHydration(page, ".uf-header");
      if (width === 390) await page.locator("summary.uf-menu").click();
      const nav = page.locator(width === 390 ? ".uf-sheet" : ".uf-nav");
      await nav.getByRole("link", { name: "Integrations" }).click();
      await expect(page).toHaveURL(/\/#alerts$/);
      await expect(page.locator("#alerts .uf-category")).toHaveText("Alerts and status pages");
      await expect
        .poll(() => belowHeader(page, "#alerts .uf-category"), `${width}px`)
        .toBeGreaterThanOrEqual(16);
      expect(await ruleOverhang(page, "#alerts"), `rule at ${width}px`).toBeLessThanOrEqual(0);
    }
  });

  test("after a link opens a view, the address follows the tabs", async ({ page }) => {
    await page.goto("/?view=status#demo");
    await hydrated(page);
    await expectSelected(page, VIEWS[2]);
    await page.getByRole("tab", { name: "Monitoring", exact: true }).click();
    await expectSelected(page, VIEWS[0]);
    await expect(page).toHaveURL(/\/\?view=monitors#demo$/);

    // So the Status pages link opens what it names, not the view left on screen.
    await page.locator(".uf-nav").getByRole("link", { name: "Status pages", exact: true }).click();
    await page.waitForURL((url) => url.search === "?view=status");
    await expectSelected(page, VIEWS[2]);

    // A plain visit keeps its plain address.
    await page.goto("/");
    await hydrated(page);
    await page.getByRole("tab", { name: "Incident timeline", exact: true }).click();
    await expectSelected(page, VIEWS[1]);
    expect(new URL(page.url()).search).toBe("");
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

  test("the FAQ and the footer still work", async ({ page }) => {
    await page.goto("/");
    const item = page.locator("#faq details").nth(1);
    await item.locator("summary").click();
    await expect(item).toHaveAttribute("open", "");
    await expect(item.locator("p")).toContainText("email, Slack, Discord or your own webhook");
    await page.locator("footer").getByRole("link", { name: "Pricing" }).click();
    await expect(page).toHaveURL(/#pricing$/);
    await expect.poll(() => belowHeader(page, "#pricing .uf-category")).toBeGreaterThanOrEqual(16);
  });

  test("a product link still opens its demo view", async ({ page }) => {
    for (const link of PRODUCT_LINKS.slice(0, 3)) {
      await page.goto(link.href);
      await expectSelected(page, link.view);
    }
    // Anything but a view of the tour leaves the default.
    await page.goto("/?view=dashboard#demo");
    await expectSelected(page, VIEWS[0]);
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

test.describe("below the tour", () => {
  test("answers each question in order, with every sample labelled", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".uf-lower h2")).toHaveText([
      "See how your service responds.",
      "Who gets alerted, and what customers see",
      "Start free, upgrade as your fleet grows",
      "Questions before you start",
      "Create your first monitor",
    ]);

    // Regions: each card says where the check ran, how long it took and what it found.
    const regions = page.locator("#regions");
    await expect(regions.getByText("Sample data", { exact: true })).toBeVisible();
    const card = regions.locator(".uf-probe").first();
    await expect(card.locator("dt")).toHaveText(["Location", "Response time", "Result"]);
    await expect(card.locator("dd")).toHaveText(["N. America (East)", "98 ms", "Up · HTTP 200"]);
    await expect(regions).toContainText("not live measurements or a list of available regions");
    await expect(regions.locator(".uf-section-lede").nth(1)).toHaveText(
      "The regional comparison below uses sample data to show what each check records.",
    );

    // Alerts: the demo's incident, and both examples labelled as samples.
    const alerts = page.locator("#alerts");
    await expect(alerts.locator(".uf-steps time")).toHaveText([
      "10:12 UTC",
      "10:15 UTC",
      "10:20 UTC",
    ]);
    const alert = alerts.locator(".uf-example").first();
    await expect(alert).toContainText("Sample alert");
    await expect(alert).toContainText("Public API is down");
    const update = alerts.locator(".uf-example").nth(1);
    await expect(update).toContainText("Sample status page");
    await expect(update).toContainText("Resolved · Public API");
    await expect(update).toContainText("after an 8-minute interruption");
  });

  test("describes only alert channels the product can deliver", async ({ page }) => {
    await page.goto("/");
    // The worker has no SMS, voice, PagerDuty or Opsgenie transport, so no
    // section offers them, pricing included.
    for (const section of ["#regions", "#alerts", "#pricing", "#faq", ".uf-final"]) {
      const text = await page.locator(section).textContent();
      expect(text, section).not.toMatch(/\bSMS\b|\bvoice\b|PagerDuty|Opsgenie|Microsoft Teams|Telegram/i);
    }
    await expect(page.locator("#alerts")).toContainText("email, Slack, Discord or a webhook");
    // No count of probe locations is claimed anywhere.
    expect(await page.locator("main").textContent()).not.toMatch(/\d+\s+(global\s+)?(probe\s+)?locations/i);
  });

  test("promises no on-call or subscriber emails, which are not sent today", async ({ page }) => {
    await page.goto("/");
    // Hidden demo views and closed FAQ answers are in the text too.
    for (const section of ["#product-tour", "#alerts", "#faq"]) {
      const text = (await page.locator(section).textContent()) ?? "";
      expect(text, section).not.toMatch(/on[- ]call|escalat|subscri|\bpaged\b/i);
    }
    // The outage alert and the recovery story stay.
    const alerts = page.locator("#alerts");
    await expect(alerts).toContainText("with a second message when it recovers");
    await expect(alerts.locator(".uf-steps li").first()).toContainText(
      "The incident opens and the monitor alerts its channels.",
    );
    await expect(alerts.locator(".uf-example").first()).toContainText("To the team's alert inbox");
  });

  test("jumps to Pricing and the FAQ land below the sticky header", async ({ page }) => {
    for (const width of [1440, 1280, 1110, 768, 390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      await waitForHydration(page, ".uf-header");
      // Pricing from the header (from the menu below 69rem), the FAQ from the footer.
      if (width < 1105) await page.locator("summary.uf-menu").click();
      await page
        .locator(width < 1105 ? ".uf-sheet" : ".uf-nav")
        .getByRole("link", { name: "Pricing" })
        .click();
      await expect(page).toHaveURL(/#pricing$/);
      await expect
        .poll(() => belowHeader(page, "#pricing .uf-category"), `Pricing at ${width}px`)
        .toBeGreaterThanOrEqual(16);
      // The section's top rule stays under the header's border, not a second line below it.
      expect(
        await ruleOverhang(page, "#pricing"),
        `Pricing rule at ${width}px`,
      ).toBeLessThanOrEqual(0);
      await page.locator("footer").getByRole("link", { name: "FAQ" }).click();
      await expect(page).toHaveURL(/#faq$/);
      await expect
        .poll(() => belowHeader(page, "#faq .uf-category"), `FAQ at ${width}px`)
        .toBeGreaterThanOrEqual(16);
      expect(await ruleOverhang(page, "#faq"), `FAQ rule at ${width}px`).toBeLessThanOrEqual(0);
    }
  });

  test("pricing keeps every plan, price, limit and sign-up link", async ({ page }) => {
    await page.goto("/");
    const pricing = page.locator("#pricing");
    await expect(pricing.locator("h3")).toHaveText(["Free", "Starter", "Growth", "Business"]);
    await expect(pricing.locator(".uf-plan-price strong")).toHaveText(["$0", "$29", "$99", "$299"]);
    await expect(pricing.locator(".uf-plan-price span")).toHaveText(Array(4).fill("/ month"));
    const limits = (plan: number) => pricing.locator(".uf-plan").nth(plan).locator(".uf-plan-limits dd");
    await expect(limits(0)).toHaveText(["10", "1", "1"]);
    await expect(limits(1)).toHaveText(["50", "5", "1"]);
    await expect(limits(2)).toHaveText(["250", "20", "10"]);
    await expect(limits(3)).toHaveText(["Unlimited", "Unlimited", "Unlimited"]);
    await expect(pricing.locator(".uf-plan").first().locator(".uf-plan-limits dt")).toHaveText([
      "Monitors",
      "Seats",
      "Status pages",
    ]);
    // One capability row per card. The catalog's SMS, voice-call, SSO and
    // advanced-analytics flags are not offered on the homepage.
    await expect(pricing.locator(".uf-plan-features li")).toHaveText([
      "Custom status-page domains (not included)",
      "Custom status-page domains (not included)",
      "Custom status-page domains",
      "Custom status-page domains",
    ]);
    await expect(pricing).not.toContainText(/\bSMS\b|\bvoice\b|\bSSO\b|analytics/i);
    const ctas = pricing.getByRole("link");
    await expect(ctas).toHaveText(["Start free", "Get started", "Get started", "Get started"]);
    for (const cta of await ctas.all()) await expect(cta).toHaveAttribute("href", "/sign-up");
  });

  test("the FAQ opens and closes from the keyboard", async ({ page }) => {
    await page.goto("/");
    const items = page.locator("#faq details");
    await expect(items).toHaveCount(4);
    const first = items.first();
    await first.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(first).toHaveAttribute("open", "");
    await expect(first.locator("p")).toContainText("as often as every 30 seconds");
    await page.keyboard.press("Space");
    await expect(first).not.toHaveAttribute("open");
    // Questions are in the Tab order, one after another.
    await page.keyboard.press("Tab");
    await expect(items.nth(1).locator("summary")).toBeFocused();
  });

  test("the last action and the footer go to destinations that exist", async ({ page }) => {
    await page.goto("/");
    const final = page.locator(".uf-final");
    await expect(final.getByRole("link", { name: "Start monitoring", exact: true })).toHaveAttribute(
      "href",
      "/sign-up",
    );
    await expect(final.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");

    const footer = page.getByRole("navigation", { name: "Footer" });
    const links = await footer.getByRole("link").evaluateAll((as) =>
      as.map((a) => ({ label: a.textContent ?? "", href: a.getAttribute("href") ?? "" })),
    );
    expect(links.map((l) => l.label)).toEqual([
      "Monitoring",
      "Alerts and status pages",
      "Pricing",
      "FAQ",
      "Documentation",
      "API reference",
      "Security overview",
      "Sign in",
      "Create an account",
    ]);
    for (const { label, href } of links) {
      if (href.startsWith("#")) {
        await expect(page.locator(href), label).toHaveCount(1);
      } else if (href.startsWith("/")) {
        expect((await page.request.get(href)).status(), label).toBe(200);
      } else {
        // The repository docs: the same URLs the header's Documentation and
        // Resources links use, not a second set to keep in step.
        expect(href, label).toMatch(/^https:\/\/github\.com\/uptime-flow\/uptimeflow\//);
        await expect(
          page.locator(`header a[href="${href}"]`),
          `${label} is also in the header`,
        ).not.toHaveCount(0);
      }
    }
  });

  test("nothing scrolls sideways from 320 px to desktop, in either theme", async ({ page }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      // 1105–1200 px: just above the 69rem breakpoint, where the full header row is tightest.
      for (const width of [320, 360, 390, 768, 1024, 1105, 1110, 1120, 1160, 1200, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/");
        const { scrollWidth, clientWidth, headerRoom } = await page.evaluate(() => {
          // Room between the header's last visible control and the bar's padding:
          // negative once the row runs into the padding, before the page scrolls.
          const bar = document.querySelector(".uf-bar")!;
          const inner =
            bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
          const shown = [...document.querySelectorAll(".uf-account > *")].filter(
            (el) => el.getBoundingClientRect().width > 0,
          );
          return {
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            headerRoom: Math.round(inner - shown.at(-1)!.getBoundingClientRect().right),
          };
        });
        expect(scrollWidth, `${colorScheme} at ${width}px`).toBeLessThanOrEqual(clientWidth);
        expect(headerRoom, `header row, ${colorScheme} at ${width}px`).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("sign-in and sign-up share the header's wordmark position, not its jump padding", async ({
    page,
  }) => {
    const wordmarkLeft = () =>
      page.locator(".uf-header .uf-brand").evaluate((el) => el.getBoundingClientRect().left);
    const scrollPadding = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop);
    for (const width of [390, 1024, 1105, 1110, 1200, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      const home = await wordmarkLeft();
      expect(await scrollPadding()).not.toBe("auto");
      for (const path of ["/sign-in", "/sign-up"]) {
        await page.goto(path);
        expect(await wordmarkLeft(), `${path} at ${width}px`).toBe(home);
        expect(await scrollPadding(), `${path} at ${width}px`).toBe("auto");
      }
    }
  });
});

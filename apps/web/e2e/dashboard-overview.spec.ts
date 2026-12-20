import { expect, test, type Locator } from "@playwright/test";
import { ORG, ORG_ID, signedIn } from "./support/no-js";

test.beforeEach(async ({ page }) => {
  await signedIn(page);
  await page.route(`**/v1/organizations/${ORG_ID}/overview`, (route) =>
    route.fulfill({
      json: {
        organization: ORG,
        role: "owner",
        stats: {
          members: 1,
          pendingInvitations: 0,
          auditEventsLast30d: 0,
          monitors: 0,
          openIncidents: 0,
        },
      },
    }),
  );
});

test("empty workspace has neutral monitor health and the four setup actions", async ({ page }) => {
  await page.goto("/dashboard");
  const health = page.getByRole("region", { name: "Monitor health" });
  await expect(health.getByRole("heading", { name: "No monitors yet" })).toBeVisible();
  await expect(health).toHaveAttribute("data-tone", "neutral");
  const setup = page.getByRole("region", { name: "Workspace setup" });
  await expect(setup.getByRole("link")).toHaveCount(4);
  await expect(setup.getByRole("link", { name: "New monitor" })).toHaveAttribute(
    "href",
    "/dashboard/monitors/new",
  );
  await setup.getByRole("button", { name: "Dismiss setup guide" }).click();
  await expect(setup).toHaveCount(0);
});

test("mobile dashboard follows the saved theme and exposes navigation to the keyboard", async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: "uf-theme", value: "light", domain: "127.0.0.1", path: "/" }]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard");
  await expect(page.getByRole("link", { name: "Uptime Flow dashboard" })).toBeVisible();
  await expect(page.locator("[data-theme-root]")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Dark mode" }).click();
  await page.reload();
  await expect(page.locator("[data-theme-root]")).toHaveAttribute("data-theme", "dark");
  const menu = page.getByRole("button", { name: "Open navigation menu" });
  await menu.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: "Mobile navigation" });
  await expect(drawer.getByRole("link", { name: "Monitors" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(menu).toBeFocused();
});

/**
 * The Overview destination wears the logo mark, not a generic icon. "Same
 * shape" is checked on what the browser actually drew: the outline's points and
 * the proportions of the painted polygon, so a mark that was swapped for another
 * icon or stretched to fill its box fails either way.
 */
async function drawnMark(scope: Locator) {
  const mark = scope.locator("svg[data-brand-mark]");
  await expect(mark).toHaveCount(1);
  return mark.evaluate((svg) => {
    const polygon = svg.querySelector("polygon");
    if (!polygon) throw new Error("brand mark has no polygon");
    const drawn = polygon.getBoundingClientRect();
    const box = svg.getBoundingClientRect();
    return {
      points: polygon.getAttribute("points"),
      viewBox: svg.getAttribute("viewBox"),
      proportions: drawn.width / drawn.height,
      box: { width: box.width, height: box.height },
      fill: getComputedStyle(polygon).fill,
    };
  });
}

async function iconBox(link: Locator) {
  return link.locator("svg").evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    return { width: box.width, height: box.height };
  });
}

async function textColour(scope: Locator) {
  return scope.evaluate((el) => getComputedStyle(el).color);
}

function expectSameShape(
  icon: Awaited<ReturnType<typeof drawnMark>>,
  logo: Awaited<ReturnType<typeof drawnMark>>,
) {
  expect(icon.points).toBe(logo.points);
  expect(icon.viewBox).toBe(logo.viewBox);
  expect(icon.proportions).toBeCloseTo(logo.proportions, 2);
}

test("the Overview icon is the header logo mark in the sidebar and the command palette", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/dashboard");
  const logo = await drawnMark(page.getByRole("link", { name: "Uptime Flow dashboard" }));
  expect(logo.points).toBeTruthy();

  const rail = page.getByRole("navigation", { name: "Main navigation" });
  const overview = rail.getByRole("link", { name: "Overview" });
  await expect(overview).toHaveAttribute("aria-current", "page");
  const icon = await drawnMark(overview);
  expectSameShape(icon, logo);
  // Sized like its neighbours, and coloured by the active link it sits in.
  expect(icon.box).toEqual(await iconBox(rail.getByRole("link", { name: "Monitors" })));
  expect(icon.fill).toBe(await textColour(overview));
  expect(icon.fill).not.toBe(await textColour(rail.getByRole("link", { name: "Monitors" })));
  await expect(rail.locator("svg.lucide-activity")).toHaveCount(0);

  // The health panel keeps its own pulse icon.
  await expect(
    page.getByRole("region", { name: "Monitor health" }).locator("svg.lucide-activity"),
  ).toHaveCount(1);

  await page.getByRole("button", { name: /^Search/ }).click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const command = palette.getByRole("option", { name: "Overview" });
  expectSameShape(await drawnMark(command), logo);
  expect((await drawnMark(command)).box).toEqual(
    await iconBox(palette.getByRole("option", { name: "Monitors" })),
  );
  await expect(palette.locator("svg.lucide-activity")).toHaveCount(0);
});

test("the Overview icon is the header logo mark in the mobile menu", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard");
  const logo = await drawnMark(page.getByRole("link", { name: "Uptime Flow dashboard" }));

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const drawer = page.getByRole("dialog", { name: "Mobile navigation" });
  const overview = drawer.getByRole("link", { name: "Overview" });
  const icon = await drawnMark(overview);
  expectSameShape(icon, logo);
  expect(icon.box).toEqual(await iconBox(drawer.getByRole("link", { name: "Monitors" })));
  expect(icon.fill).toBe(await textColour(overview));
  await expect(drawer.locator("svg.lucide-activity")).toHaveCount(0);
});

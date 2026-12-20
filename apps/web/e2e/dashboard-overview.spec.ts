import { expect, test } from "@playwright/test";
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

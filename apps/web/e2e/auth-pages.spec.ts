import { expect, test, type Page, type Request } from "@playwright/test";

/**
 * /sign-in and /sign-up in the homepage's design (components/auth/
 * account-shell.tsx, account-form.tsx, app/auth.css).
 *
 *  - Theme: the homepage's choice (the `uf-theme` cookie) or, until there is
 *    one, the system setting — rendered by the server, so it holds without
 *    JavaScript too.
 *  - The way in: the homepage's "Start monitoring", "Sign up" and "Sign in"
 *    reach the right form, and each form links to the other.
 *  - What a person sees: the confirmation after signing up, field problems
 *    beside their field, progress while a request is out, and an answer when
 *    GitHub or Google cannot be used.
 *  - Keyboard order, and no sideways scrolling down to 320 px.
 *
 * The API is stubbed by path, as in the other form specs. The flows against a
 * real API (verification email, two-factor) are exercised separately.
 */

const SIGNIN = /\/api\/auth\/sign-in\/email$/;
const SIGNUP = /\/api\/auth\/sign-up\/email$/;
const SOCIAL = /\/api\/auth\/sign-in\/social$/;
// Synthetic, and distinctive so a leak would be searchable.
const PASSWORD = "SyntheticTestPassword-DO-NOT-USE-7d20c1";
const LIGHT = "rgb(252, 252, 253)";
const DARK = "rgb(16, 16, 25)";

const root = (page: Page) => page.locator("[data-theme-root]");
const themeSwitch = (page: Page) => page.getByRole("group", { name: "Color theme" });
const background = (page: Page) =>
  page.locator(".uf-auth").evaluate((el) => getComputedStyle(el).backgroundColor);

/** Server-rendered first; wait until React owns the field before typing. */
async function hydrated(page: Page, selector = "#email") {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps"));
  }, selector);
}

function posts(page: Page, endpoint: RegExp): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    if (endpoint.test(r.url()) && r.method() === "POST") seen.push(r);
  });
  return seen;
}

/** Every request to the endpoint, whatever its method: a CORS preflight counts too. */
function requests(page: Page, endpoint: RegExp): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    if (endpoint.test(r.url())) seen.push(r);
  });
  return seen;
}

/**
 * The empty sign-up form after a submit: a message under each field, and each
 * field marked invalid and described by its message (hint after it), so a
 * screen reader gives the problem with the field.
 */
async function expectEveryFieldNamedAsEmpty(page: Page) {
  const empty = [
    ["name", "Enter your full name.", "Enter your full name."],
    [
      "email",
      "Enter your email address.",
      "Enter your email address. We'll send a verification link to this address.",
    ],
    ["password", "Enter a password.", "Enter a password. At least 12 characters."],
  ] as const;
  for (const [field, message, description] of empty) {
    await expect(page.locator(`#${field}-error`)).toHaveText(message);
    await expect(page.locator(`#${field}-error`)).toBeVisible();
    await expect(page.locator(`#${field}`)).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator(`#${field}`)).toHaveAttribute(
      "aria-describedby",
      new RegExp(`(^| )${field}-error( |$)`),
    );
    await expect(page.locator(`#${field}`)).toHaveAccessibleDescription(description);
  }
  await expect(page.locator(".uf-auth-field-error")).toHaveCount(3);
}

test.describe("theme", () => {
  for (const path of ["/sign-in", "/sign-up"]) {
    test(`${path} follows the system until the visitor chooses`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(path);
      await expect(root(page)).toHaveAttribute("data-theme", "system");
      await expect.poll(() => background(page)).toBe(LIGHT);

      await page.emulateMedia({ colorScheme: "dark" });
      await expect.poll(() => background(page)).toBe(DARK);
    });
  }

  test("the choice made on the homepage carries into both pages", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await hydrated(page, ".uf-tabs [role=tab]");
    await themeSwitch(page).getByRole("button", { name: "Light mode" }).click();

    await page.locator(".uf-account .uf-signin").click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(root(page)).toHaveAttribute("data-theme", "light");
    await expect.poll(() => background(page)).toBe(LIGHT);

    await page.getByRole("link", { name: "Create an account" }).click();
    await expect(page).toHaveURL(/\/sign-up$/);
    await expect(root(page)).toHaveAttribute("data-theme", "light");

    // And back the other way, against a light system.
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await hydrated(page, ".uf-tabs [role=tab]");
    await themeSwitch(page).getByRole("button", { name: "Dark mode" }).click();
    await page.locator(".uf-account .uf-signup").click();
    await expect(root(page)).toHaveAttribute("data-theme", "dark");
    await expect.poll(() => background(page)).toBe(DARK);
  });

  test.describe("without JavaScript", () => {
    test.use({ javaScriptEnabled: false, colorScheme: "dark" });

    test("the stored choice is still what renders", async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "uf-theme", value: "light", url: baseURL! }]);
      for (const path of ["/sign-in", "/sign-up"]) {
        await page.goto(path);
        await expect(root(page)).toHaveAttribute("data-theme", "light");
        await expect.poll(() => background(page)).toBe(LIGHT);
      }
    });
  });
});

test("the homepage's actions reach the right forms, and each form links to the other", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .locator("#product-tour")
    .getByRole("link", { name: "Start monitoring", exact: true })
    .click();
  await expect(page).toHaveURL(/\/sign-up$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create your account");
  await expect(page).toHaveTitle("Create your account · Uptime Flow");
  await expect(page.locator(".uf-auth-header .uf-brand")).toHaveText("Uptime Flow");

  await page.locator(".uf-auth-switch").getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await expect(page).toHaveTitle("Sign in · Uptime Flow");

  await page.getByRole("link", { name: "Create an account" }).click();
  await expect(page).toHaveURL(/\/sign-up$/);

  // The wordmark goes home, and the header's own Sign in and Sign up arrive too.
  await page.getByRole("link", { name: "Uptime Flow home" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.locator(".uf-account .uf-signin").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
  await page.goto("/");
  await page.locator(".uf-account .uf-signup").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create your account");
});

test.describe("sign-up", () => {
  test("names the address the link went to and what to do next", async ({ page }) => {
    await page.route(SIGNUP, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: null, user: { id: "stub", email: "ada@example.test" } }),
      }),
    );
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.fill("#name", "Ada Probe");
    await page.fill("#email", "ada@example.test");
    await page.fill("#password", PASSWORD);
    await page.click("button[type=submit]");

    // Focus moves to the confirmation, so a screen reader starts there.
    await expect(page.getByRole("heading", { level: 1, name: "Check your inbox" })).toBeFocused();
    await expect(page.locator(".uf-auth-lede")).toHaveText(
      "We sent a verification link to ada@example.test.",
    );
    await expect(page.locator(".uf-auth-steps > li")).toHaveText([
      /subject Verify your email address/,
      /Verify email in this browser\. The link expires in one hour/,
      /signed in/,
    ]);
    await expect(page.getByRole("link", { name: "sign in", exact: true })).toHaveAttribute(
      "href",
      "/sign-in",
    );

    // A mistyped address: back to the form, with what was typed kept and focus
    // in the address.
    await page.getByRole("button", { name: "Use a different email" }).click();
    await expect(page.locator("#email")).toBeFocused();
    await expect(page.locator("#email")).toHaveValue("ada@example.test");
    await expect(page.locator("#name")).toHaveValue("Ada Probe");
  });

  test("keeps the 12-character rule, shown at the field, before anything is sent", async ({ page }) => {
    const signups = posts(page, SIGNUP);
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.fill("#name", "Short Probe");
    await page.fill("#email", "short@example.test");
    await page.fill("#password", "elevenchars");
    await page.click("button[type=submit]");

    const password = page.locator("#password");
    await expect(page.locator("#password-error")).toHaveText("Password must be at least 12 characters.");
    await expect(password).toBeFocused();
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAttribute("aria-describedby", /password-error/);
    expect(signups, "the rule must hold before a request is made").toHaveLength(0);

    // Typing again clears it.
    await page.fill("#password", PASSWORD);
    await expect(page.locator("#password-error")).toHaveCount(0);
  });

  test("names every empty field at that field, starts at the first, and sends nothing", async ({
    page,
  }) => {
    const signups = requests(page, SIGNUP);
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.click("button[type=submit]");

    await expectEveryFieldNamedAsEmpty(page);
    await expect(page.locator("#name")).toBeFocused();
    expect(signups, "an incomplete form must not reach the API").toHaveLength(0);
  });

  test("Enter in Full name on the empty form keeps focus there, names all three, sends nothing", async ({
    page,
  }) => {
    const signups = requests(page, SIGNUP);
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    // By keyboard, as a visitor gets there: the logo, then Full name.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(page.locator("#name")).toBeFocused();
    // Any moment focus leaves a field from here on, even to come straight back.
    await page.evaluate(() => {
      const w = window as Window & { focusLeft?: string[] };
      w.focusLeft = [];
      document.addEventListener("focusout", (e) => w.focusLeft?.push((e.target as Element).id));
    });

    await page.keyboard.press("Enter");

    await expectEveryFieldNamedAsEmpty(page);
    // Focus was already where it would have gone. It stays, never leaving.
    await expect(page.locator("#name")).toBeFocused();
    expect(
      await page.evaluate(() => (window as Window & { focusLeft?: string[] }).focusLeft),
    ).toEqual([]);
    // Handled on the page: no native submission either.
    await expect(page).toHaveURL(/\/sign-up$/);
    expect(signups, "an incomplete form must not reach the API").toHaveLength(0);
  });

  test("names only an empty name, and keeps any other exactly as typed, spaces and all", async ({
    page,
  }) => {
    const sent: Record<string, unknown>[] = [];
    await page.route(SIGNUP, async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: null, user: { id: "stub", email: "spaced@example.test" } }),
      });
    });
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.fill("#email", "spaced@example.test");
    await page.fill("#password", PASSWORD);

    // Empty: named at the field, and nothing is sent.
    await page.click("button[type=submit]");
    await expect(page.locator("#name-error")).toHaveText("Enter your full name.");
    await expect(page.locator(".uf-auth-field-error")).toHaveCount(1);
    expect(sent).toHaveLength(0);

    // Anything typed is a name, as it always has been: spaces before, between
    // and after, or spaces alone. Each is sent exactly as typed, and the field
    // still shows it exactly on the way back to the form.
    for (const [index, typed] of ["  Ada  Lovelace ", "   "].entries()) {
      await page.locator("#name").clear();
      await page.locator("#name").pressSequentially(typed);
      await page.click("button[type=submit]");
      await expect(page.getByRole("heading", { level: 1, name: "Check your inbox" })).toBeFocused();
      expect(sent).toHaveLength(index + 1);
      expect(sent[index]?.name).toBe(typed);
      expect(sent[index]).toMatchObject({ email: "spaced@example.test", password: PASSWORD });

      await page.getByRole("button", { name: "Use a different email" }).click();
      await expect(page.locator("#name")).toHaveValue(typed);
      await expect(page.locator("#name-error")).toHaveCount(0);
    }
  });

  test("keeps what was typed, and starts at the first field still to fix", async ({ page }) => {
    const signups = requests(page, SIGNUP);
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.fill("#name", "Ada Probe");
    await page.fill("#password", "elevenchars");
    await page.press("#password", "Enter");

    // Every problem at once: the empty address, and the existing length rule.
    await expect(page.locator("#email-error")).toHaveText("Enter your email address.");
    await expect(page.locator("#password-error")).toHaveText(
      "Password must be at least 12 characters.",
    );
    await expect(page.locator("#name-error")).toHaveCount(0);
    await expect(page.locator("#name")).not.toHaveAttribute("aria-invalid");
    await expect(page.locator("#email")).toBeFocused();

    await expect(page.locator("#name")).toHaveValue("Ada Probe");
    await expect(page.locator("#email")).toHaveValue("");
    await expect(page.locator("#password")).toHaveValue("elevenchars");
    expect(signups, "an incomplete form must not reach the API").toHaveLength(0);
  });

  test("fixing a field clears its message, and the corrected form signs up as before", async ({
    page,
  }) => {
    const sent: Record<string, unknown>[] = [];
    await page.route(SIGNUP, async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: null, user: { id: "stub", email: "fixed@example.test" } }),
      });
    });
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    await page.click("button[type=submit]");
    await expect(page.locator(".uf-auth-field-error")).toHaveCount(3);

    // Each message goes as soon as its field is edited; the others stay.
    const fixes = [
      ["#name", "Fixed Probe"],
      ["#email", "fixed@example.test"],
      ["#password", PASSWORD],
    ] as const;
    for (const [index, [field, value]] of fixes.entries()) {
      await page.fill(field, value);
      await expect(page.locator(`${field}-error`)).toHaveCount(0);
      await expect(page.locator(field)).not.toHaveAttribute("aria-invalid");
      await expect(page.locator(field)).not.toHaveAttribute("aria-describedby", /-error/);
      await expect(page.locator(".uf-auth-field-error")).toHaveCount(fixes.length - 1 - index);
    }
    await expect(page.locator("#password-hint")).toHaveText("At least 12 characters.");

    await page.click("button[type=submit]");
    await expect(page.getByRole("heading", { level: 1, name: "Check your inbox" })).toBeFocused();
    await expect(page.locator(".uf-auth-lede")).toHaveText(
      "We sent a verification link to fixed@example.test.",
    );
    // Exactly one request, with what was typed: the empty submit sent none.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      name: "Fixed Probe",
      email: "fixed@example.test",
      password: PASSWORD,
      callbackURL: "http://127.0.0.1:3100/verify-email",
    });
  });
});

test.describe("sign-in", () => {
  test("names an empty field without sending anything", async ({ page }) => {
    const signIns = posts(page, SIGNIN);
    await page.goto("/sign-in");
    await hydrated(page);
    await page.click("button[type=submit]");

    await expect(page.locator("#email-error")).toHaveText("Enter your email address.");
    await expect(page.locator("#password-error")).toHaveText("Enter your password.");
    await expect(page.locator("#email")).toBeFocused();

    await page.fill("#email", "probe@example.test");
    await expect(page.locator("#email-error")).toHaveCount(0);
    await expect(page.locator("#password-error")).toBeVisible();
    expect(signIns).toHaveLength(0);
  });

  test("shows progress while the request is out, then the refusal on both fields", async ({ page }) => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route(SIGNIN, async (route) => {
      await answered;
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }),
      });
    });
    await page.goto("/sign-in");
    await hydrated(page);
    await page.fill("#email", "probe@example.test");
    await page.fill("#password", PASSWORD);
    await page.press("#password", "Enter");

    const submit = page.locator("button[type=submit]");
    await expect(submit).toHaveText("Signing in…");
    await expect(submit).toBeDisabled();
    await expect(submit.locator(".animate-spin")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Continue with GitHub" })).toBeDisabled();
    await expect(page.locator("p.sr-only[role=status]")).toHaveText("Signing in…");

    answer();
    await expect(page.locator("#sign-in-error")).toHaveText("Invalid email or password.");
    await expect(submit).toHaveText("Sign in");
    await expect(submit).toBeEnabled();
    for (const field of ["#email", "#password"]) {
      await expect(page.locator(field)).toHaveAttribute("aria-invalid", "true");
      await expect(page.locator(field)).toHaveAttribute("aria-describedby", /sign-in-error/);
    }
    await expect(page.locator("#password")).toBeFocused();
  });

  test("a provider the API has no credentials for says so, instead of doing nothing", async ({
    page,
  }) => {
    await page.route(SOCIAL, (route) =>
      route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ code: "PROVIDER_NOT_FOUND", message: "Provider not found" }),
      }),
    );
    await page.goto("/sign-in");
    await hydrated(page);
    await page.getByRole("button", { name: "Continue with GitHub" }).click();

    await expect(
      page.getByText(
        "GitHub sign-in isn't available right now. Sign in with your email and password instead.",
      ),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue with GitHub" })).toBeEnabled();
    await expect(page.locator("button[type=submit]")).toBeEnabled();
  });

  test("a provider that answers takes the browser there, with the same callback as before", async ({
    page,
  }) => {
    const socials = posts(page, SOCIAL);
    await page.route(SOCIAL, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ url: "http://127.0.0.1:3100/?provider=stub", redirect: true }),
      }),
    );
    await page.goto("/sign-in");
    await hydrated(page);
    await page.getByRole("button", { name: "Continue with Google" }).click();

    await expect(page).toHaveURL(/\/\?provider=stub$/);
    expect(socials).toHaveLength(1);
    const body = JSON.parse(socials[0]!.postData() ?? "{}");
    expect(body.provider).toBe("google");
    expect(body.callbackURL).toBe("http://127.0.0.1:3100/dashboard");
  });
});

test.describe("filled before the page's script runs", () => {
  // A password manager, or someone typing while the page loads on a slow
  // connection: the values are in the server-rendered fields before React is.
  async function fillBeforeHydration(page: Page, path: string, values: Record<string, string>) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/_next\/static\/chunks\/.*\.js$/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(path, { waitUntil: "domcontentloaded" });
    for (const [selector, value] of Object.entries(values)) await page.fill(selector, value);
    release();
    await hydrated(page, Object.keys(values)[0]);
  }

  test("sign-in sends what the fields show", async ({ page }) => {
    const sent: unknown[] = [];
    await page.route(SIGNIN, async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }),
      });
    });
    await fillBeforeHydration(page, "/sign-in", { "#email": "early@example.test", "#password": PASSWORD });
    await page.click("button[type=submit]");

    await expect(page.locator("#sign-in-error")).toHaveText("Invalid email or password.");
    expect(sent).toEqual([{ email: "early@example.test", password: PASSWORD }]);
    // Still on screen after the re-render the refusal caused.
    await expect(page.locator("#email")).toHaveValue("early@example.test");
    await expect(page.locator("#password")).toHaveValue(PASSWORD);
  });

  test("sign-up keeps them through typing elsewhere, and sends them", async ({ page }) => {
    const sent: Record<string, unknown>[] = [];
    await page.route(SIGNUP, async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: null, user: { id: "stub" } }),
      });
    });
    await fillBeforeHydration(page, "/sign-up", { "#name": "Early Bird", "#email": "early@example.test" });
    // Typing re-renders the whole form; the early values must not be wiped.
    await page.fill("#password", PASSWORD);
    await expect(page.locator("#name")).toHaveValue("Early Bird");
    await expect(page.locator("#email")).toHaveValue("early@example.test");
    await page.click("button[type=submit]");

    await expect(page.locator(".uf-auth-lede")).toHaveText(
      "We sent a verification link to early@example.test.",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ name: "Early Bird", email: "early@example.test", password: PASSWORD });
  });
});

test.describe("keyboard", () => {
  /** What each Tab press lands on, by id or accessible name. */
  async function tabOrder(page: Page, presses: number): Promise<string[]> {
    const order: string[] = [];
    for (let i = 0; i < presses; i++) {
      await page.keyboard.press("Tab");
      order.push(
        await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el) return "(none)";
          if (el.id) return `#${el.id}`;
          return el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.tagName;
        }),
      );
    }
    return order;
  }

  test("sign-in is reached top to bottom, in reading order", async ({ page }) => {
    await page.goto("/sign-in");
    await hydrated(page);
    expect(await tabOrder(page, 9)).toEqual([
      "Uptime Flow home",
      "#email",
      "#password",
      "Show password",
      "Forgot password?",
      "Sign in",
      "Continue with GitHub",
      "Continue with Google",
      "Create an account",
    ]);
  });

  test("sign-up is reached top to bottom, in reading order", async ({ page }) => {
    await page.goto("/sign-up");
    await hydrated(page, "#name");
    expect(await tabOrder(page, 7)).toEqual([
      "Uptime Flow home",
      "#name",
      "#email",
      "#password",
      "Show password",
      "Create account",
      "Sign in",
    ]);
  });

  test("the show/hide control reveals the password and says which it will do", async ({ page }) => {
    await page.goto("/sign-in");
    await hydrated(page);
    await page.fill("#password", PASSWORD);
    await page.getByRole("button", { name: "Show password" }).press("Enter");
    await expect(page.locator("#password")).toHaveAttribute("type", "text");
    await expect(page.getByRole("button", { name: "Hide password" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("#password")).toHaveAttribute("type", "password");
  });
});

test("nothing scrolls sideways from 320 px to desktop, in either theme", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 360, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ["/sign-in", "/sign-up"]) {
        await page.goto(path);
        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(scrollWidth, `${path}, ${colorScheme}, ${width}px`).toBeLessThanOrEqual(clientWidth);
      }
    }
  }
});

test("the confirmation fits a long address at 320 px", async ({ page }) => {
  const address = "first.middle.last-name+monitoring-alerts@subdomain.example-company.test";
  await page.route(SIGNUP, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: null, user: { id: "stub", email: address } }),
    }),
  );
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/sign-up");
  await hydrated(page, "#name");
  await page.fill("#name", "Long Address");
  await page.fill("#email", address);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  await expect(page.locator(".uf-auth-lede strong")).toHaveText(address);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

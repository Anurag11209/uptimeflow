import { describe, expect, it } from "vitest";
import { GET, POST } from "../app/theme/route";
import { THEME_COOKIE, parseThemeChoice, themeCookie, themeSetting } from "../lib/theme";

const post = (
  body: string,
  headers: Record<string, string> = {},
  url = "http://localhost:3000/theme",
) =>
  POST(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body,
    }),
  );

describe("theme helpers", () => {
  const JUNK = [undefined, null, "", "LIGHT", "light;", "system", "blue", 1];

  it("accepts only light or dark as a choice", () => {
    expect(parseThemeChoice("light")).toBe("light");
    expect(parseThemeChoice("dark")).toBe("dark");
    for (const junk of JUNK) expect(parseThemeChoice(junk)).toBeNull();
  });

  it("follows the system until the visitor has chosen", () => {
    expect(themeSetting("light")).toBe("light");
    expect(themeSetting("dark")).toBe("dark");
    for (const junk of JUNK) expect(themeSetting(junk)).toBe("system");
  });

  it("builds the cookie the browser writes, Secure only over https", () => {
    expect(themeCookie("light", false)).toBe(
      `${THEME_COOKIE}=light; Path=/; Max-Age=31536000; SameSite=Lax`,
    );
    expect(themeCookie("dark", true)).toMatch(/; Secure$/);
  });
});

describe("/theme (no-JS fallback)", () => {
  it("sets the chosen theme and sends the browser home with a 303 and a relative Location", async () => {
    const res = await post("theme=light");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(new RegExp(`^${THEME_COOKIE}=light;`));
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).not.toMatch(/Secure/);
  });

  it("stores the dark choice too", async () => {
    const res = await post("theme=dark");
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^${THEME_COOKIE}=dark;`));
  });

  it("leaves the current setting alone for anything it does not recognise", async () => {
    for (const body of ["theme=%3Cscript%3E", "theme=system", "", "other=1"]) {
      const res = await post(body);
      expect(res.status).toBe(303);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("location")).toBe("/");
    }
  });

  it("marks the cookie Secure behind an https proxy", async () => {
    const res = await post("theme=dark", { "x-forwarded-proto": "https" });
    expect(res.headers.get("set-cookie")).toMatch(/Secure/);
  });

  it("never takes its destination from the request", async () => {
    const res = await post(
      "theme=light&next=https://evil.example/",
      {},
      "http://localhost:3000/theme?next=//evil.example",
    );
    expect(res.headers.get("location")).toBe("/");
  });

  it("answers a stray GET by going home", async () => {
    const res = await GET();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
  });
});

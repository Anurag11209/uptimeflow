import { expect, test, type Page } from "@playwright/test";
import {
  ORG_ID,
  PROBE_NAME,
  nativeSubmit,
  signedIn,
  watch,
} from "./support/no-js";

/**
 * The last forms in the app that still fell back to a GET.
 *
 * None of these carries a credential or a personal identifier, which is why
 * they were left out of the three earlier PRs. They are fixed so the rule can
 * be stated as "no form submits as GET", with no exception for "not sensitive
 * enough" — a judgement that was already wrong twice: the organization form's
 * billingContact is a person's address (missed), and a monitor's `name` is a
 * server label (matched).
 *
 * What they did do is real, if duller than a leak: submitting before hydration
 * navigated away and silently discarded everything typed in.
 *
 * Covered here: the two that a browser can reach with a stubbed session, plus
 * the dynamic incident fallback, plus the hydrated path of the shared monitor
 * form. The maintenance form is NOT here, deliberately — it lives inside a
 * dialog opened by a click handler, so with JavaScript off it cannot be
 * rendered at all, and there is no pre-hydration window either: the click that
 * opens it is itself JavaScript. Its fix is pure hardening, and the unit test
 * is where that belongs.
 */

const PROBE_HOST = "synthetic-probe-do-not-use-4a19.example.test";

const INCIDENT_ID = "01a24df4-14eb-77c6-950b-820b803856c3";

const INCIDENT = {
  id: INCIDENT_ID,
  status: "OPEN",
  severity: "MAJOR",
  title: "Probe incident",
  summary: null,
  monitorId: null,
  monitorName: null,
  startedAt: "2026-12-01T00:00:00.000Z",
  acknowledgedAt: null,
  acknowledgedById: null,
  resolvedAt: null,
  durationSec: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  cause: null,
  events: [],
};

/** Field values must not appear in any request URL or history entry. */
function expectNothingInUrls(
  seen: { urls: string[]; navigations: string[] },
  fallback: string,
  page: Page,
  landsOn: string,
) {
  const dirty = (u: string) =>
    u.includes(PROBE_NAME) || /[?&](name|org-name|slug|url|body|comment)=/.test(u);

  const leaked = seen.urls.filter(dirty);
  expect(leaked, `field values reached a request URL: ${leaked.join(", ")}`).toEqual([]);
  const leakedNavs = seen.navigations.filter(dirty);
  expect(leakedNavs, `field values reached a history entry: ${leakedNavs.join(", ")}`).toEqual([]);

  expect(
    seen.urls.some((u) => u.includes(fallback)),
    `nothing posted to ${fallback}`,
  ).toBe(true);
  expect(page.url(), `did not land on ${landsOn}`).toContain(landsOn);
  expect(page.url(), "no js=required marker").toContain("js=required");
}

test("new monitor: an unhydrated submit posts instead of discarding the form", async ({
  page,
  context,
}) => {
  await signedIn(context, page);
  const seen = watch(page);

  await page.goto("/dashboard/monitors/new");
  await page.waitForSelector("#name");
  await page.fill("#name", PROBE_NAME);
  await nativeSubmit(page, "name");

  expectNothingInUrls(seen, "/dashboard/monitors/new/unsupported", page, "/dashboard/monitors");
});

test("create organization: an unhydrated submit posts instead of discarding the form", async ({
  page,
  context,
}) => {
  await signedIn(context, page);
  const seen = watch(page);

  await page.goto("/create-organization");
  await page.waitForSelector("#org-name");
  await page.fill("#org-name", PROBE_NAME);
  await nativeSubmit(page, "org-name");

  expectNothingInUrls(seen, "/create-organization/unsupported", page, "/create-organization");
});

test("incident comment: the fallback returns to that incident, not to a list", async ({
  page,
  context,
}) => {
  await signedIn(context, page);
  await page.route(new RegExp(`/v1/organizations/${ORG_ID}/incidents/${INCIDENT_ID}$`), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(INCIDENT),
    }),
  );
  const seen = watch(page);

  await page.goto(`/dashboard/incidents/${INCIDENT_ID}`);
  await page.waitForSelector("#incident-comment");
  await page.fill("#incident-comment", `${PROBE_NAME} comment body`);
  await nativeSubmit(page, "incident-comment");

  // The comment text is the point: an incident comment written during an outage
  // can quote a customer name, an internal hostname or a stack trace.
  expectNothingInUrls(
    seen,
    `/dashboard/incidents/${INCIDENT_ID}/unsupported`,
    page,
    `/dashboard/incidents/${INCIDENT_ID}`,
  );
  // The id survived the round trip rather than dumping the user on the list.
  expect(page.url()).toContain(INCIDENT_ID);
});

test("the shared monitor form still submits normally once hydrated", async ({ page, context }) => {
  // The fallback action is passed in as a prop, so a wrong prop would break the
  // real submit on both host pages at once.
  await signedIn(context, page);
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(r.url());
  });

  await page.goto("/dashboard/monitors/new");
  await page.waitForSelector("#name");
  await page.fill("#name", PROBE_NAME);
  await page.fill("#url", "https://probe.example.test/health");
  await page.click('button[type="submit"]');
  await page.waitForTimeout(2000);

  expect(
    posts.filter((u) => u.includes("/unsupported")),
    "a hydrated submit reached the no-JS fallback",
  ).toEqual([]);
  expect(
    posts.some((u) => u.includes("/v1/")),
    `hydrated submit did not reach the API; posts: ${posts.join(", ")}`,
  ).toBe(true);
});

/**
 * The one form among these eight whose inputs actually serialised.
 *
 * `name="domain"` and `name="statusPageId"` sit on inputs inside the add-domain
 * form, so unlike its seven siblings a native submit really did put their
 * values in the request line:
 *
 *     GET /dashboard/settings/domains?domain=<hostname>&statusPageId=<uuid>
 *
 * A hostname a customer is about to point at us is not a credential, but it is
 * their infrastructure, and it landed in the address bar, the history and every
 * access log on the way.
 */
test("custom domain: the hostname does not reach the URL", async ({ page, context }) => {
  await signedIn(context, page);
  const seen = watch(page);

  await page.goto("/dashboard/settings/domains");
  await page.waitForSelector("#cd-domain");
  await page.fill("#cd-domain", PROBE_HOST);
  await nativeSubmit(page, "cd-domain");

  const dirty = (u: string) => u.includes(PROBE_HOST) || /[?&](domain|statusPageId)=/.test(u);
  const leaked = seen.urls.filter(dirty);
  expect(leaked, `hostname reached a request URL: ${leaked.join(", ")}`).toEqual([]);
  const leakedNavs = seen.navigations.filter(dirty);
  expect(leakedNavs, `hostname reached a history entry: ${leakedNavs.join(", ")}`).toEqual([]);

  expect(
    seen.urls.some((u) => u.includes("/dashboard/settings/domains/unsupported")),
    "nothing posted to the domains fallback",
  ).toBe(true);
  expect(page.url()).toContain("js=required");
});

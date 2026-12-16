import { defineConfig } from "@playwright/test";
import { API_ORIGIN, APP_HOST, HOST_RESOLVER_RULES } from "./e2e/support/split-host-hosts";

/**
 * Browser tests. Not part of `pnpm test`, but CI does run them.
 *
 * They need two things the default test task does not provide: a PRODUCTION
 * build, because the faults they guard against cannot occur in `next dev` —
 * which never prerenders, so the CSP nonce mismatch cannot appear — and a real
 * browser to enforce the policy. `vitest` only collects test files under
 * `tests/`, so these specs stay out of the unit suite; they run in their own
 * `Browser regressions` job, which builds first and installs Chromium
 * (.github/workflows/ci.yml).
 *
 * Locally:
 *
 *   pnpm --filter @backend-uptime/web exec playwright install chromium   (once)
 *   pnpm --filter @backend-uptime/web test:e2e
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  // One worker: the specs assert on a shared server's request log.
  workers: 1,
  reporter: [["list"]],
  // A spec that cannot run must fail the job, not be quietly skipped.
  forbidOnly: !!process.env.CI,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:3100",
    // The split-host spec's app and API hostnames resolve to this machine, in
    // every spec — so none of them can ever look those names up for real.
    launchOptions: { args: [`--host-resolver-rules=${HOST_RESOLVER_RULES}`] },
  },
  webServer: {
    // The runtime that actually ships. apps/web/Dockerfile runs
    // `node apps/web/server.js` out of Next's standalone bundle, not
    // `next start` — which warns that it does not support `output: standalone`
    // at all. Since every fault these specs cover exists only in a production
    // render, testing the wrong server would be a real blind spot: middleware
    // that failed to bundle into standalone would pass under `next start` and
    // break in production.
    //
    // In CI the build comes from the workflow's own `pnpm build` step, the same
    // one the deploy image runs. Locally, build first so a bare `test:e2e`
    // works from a clean tree.
    command: process.env.CI
      ? "pnpm run start:standalone"
      : "next build && pnpm run start:standalone",
    url: "http://127.0.0.1:3100/sign-up",
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    // The API on its own hostname, as deployed (e2e/support/split-host-hosts.ts).
    // The other specs stub the API by path, so its origin does not matter to
    // them. Must match the CI build step's env in .github/workflows/ci.yml.
    env: {
      NEXT_PUBLIC_API_URL: API_ORIGIN,
      NEXT_PUBLIC_APP_HOSTNAMES: APP_HOST,
      NODE_ENV: "production",
      PORT: "3100",
    },
  },
});

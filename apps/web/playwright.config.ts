import { defineConfig } from "@playwright/test";

/**
 * Browser tests, run on demand — not part of `pnpm test`.
 *
 * They need a production build (the bug they guard against only exists there:
 * `next dev` never prerenders, so the nonce mismatch cannot appear) and a real
 * browser enforcing the CSP. CI has neither a build step before tests nor a
 * browser, so wiring these into the default task would turn every CI run red
 * for the wrong reason. `vitest` only collects test files under `tests/`, so these
 * specs stay out of its way too.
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
  use: { baseURL: "http://127.0.0.1:3100" },
  webServer: {
    command: "next build && next start --port 3100",
    url: "http://127.0.0.1:3100/sign-up",
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    env: { NEXT_PUBLIC_API_URL: "http://localhost:4000", NODE_ENV: "production" },
  },
});

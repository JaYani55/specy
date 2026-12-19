import { defineConfig } from "@playwright/test";

/**
 * Phase 3 of specs/plans/frontend-performance-testing.md — browser
 * performance budgets (FCP/LCP/JS-transfer/long tasks).
 *
 * Runs against the production build (`vite preview`), API responses are
 * mocked via Playwright route interception for determinism (no Supabase /
 * wrangler needed). Intended for pre-release / nightly runs:
 *
 *   npm run build         (perf tests must measure a prod build)
 *   npm run test:perf     (first run: npx playwright install chromium)
 */
export default defineConfig({
  testDir: "tests/perf",
  timeout: 60_000,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    headless: true,
    viewport: { width: 1280, height: 800 },
  },
  webServer: {
    command: "npx vite preview --port 4173 --strictPort",
    port: 4173,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});

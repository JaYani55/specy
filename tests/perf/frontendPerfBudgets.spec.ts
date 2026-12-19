/**
 * Frontend performance budgets — Phase 3 of
 * specs/plans/frontend-performance-testing.md.
 *
 * Measures the login path of the production build (the unauthenticated
 * first-paint route: lazily loads only the auth shell) and asserts budgets.
 * Failures mean a bundle/perf regression — fix the build, never raise a
 * budget without measuring why it grew (same ratchet policy as
 * tests/frontendBundleBudget.test.mjs).
 *
 * All API traffic is intercepted and stubbed and the CPU is throttled 4x:
 * the numbers are deterministic and independent of Supabase/Cloudflare.
 */
import { test, expect, type Page } from "@playwright/test";

// Budgets (ratchet down as improvements land — measured 2026-12-19).
const BUDGETS = {
  /** First Contentful Paint, 4x CPU throttle, ms. */
  fcpMs: 2500,
  /** Largest Contentful Paint, 4x CPU throttle, ms. */
  lcpMs: 4000,
  /** JS transferred on the login path, KB (compressed). */
  jsKb: 400,
  /** Long tasks (>50 ms) during load, count. */
  longTasks: 30,
};

const SUPABASE_URL = "**://*.supabase.co/**";

/**
 * Stub every outbound call the app makes before login: Supabase auth
 * endpoints, REST queries, core API. AuthContext must resolve
 * "not logged in" for the login screen to appear.
 */
const stubBackend = async (page: Page) => {
  await page.route(SUPABASE_URL, (route) => {
    const url = route.request().url();
    if (url.includes("/auth/v1/")) {
      return route.fulfill({ status: 401, contentType: "application/json", body: '{"message":"no session"}' });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  );
};

const trackVitals = async (page: Page) => {
  await page.addInitScript(() => {
    type Vitals = { fcp: number; lcp: number; longTasks: number };
    const w = window as unknown as { __vitals: Vitals };
    w.__vitals = { fcp: 0, lcp: 0, longTasks: 0 };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === "first-contentful-paint") w.__vitals.fcp = entry.startTime;
      }
    }).observe({ type: "paint", buffered: true });
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      w.__vitals.lcp = entries[entries.length - 1]?.startTime ?? 0;
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      w.__vitals.longTasks += list.getEntries().length;
    }).observe({ type: "longtask", buffered: true });
  });
};

test("login path meets performance budgets (prod build, 4x CPU throttle)", async ({ page }) => {
  await stubBackend(page);
  await trackVitals(page);

  // 4x CPU throttle for a realistic low-end measurement.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  await page.goto("/login", { waitUntil: "networkidle" });

  // The lazy login chunk must have mounted: an input is visible.
  await page.waitForSelector("input", { timeout: 30_000 });

  const vitals = await page.evaluate(
    () => (window as unknown as { __vitals: { fcp: number; lcp: number; longTasks: number } }).__vitals,
  );
  const jsKb = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .filter((e) => e.name.endsWith(".js"))
      .reduce((sum, e) => sum + (e as PerformanceResourceTiming).transferSize, 0) / 1024,
  );

  console.log(
    `[perf] FCP ${vitals.fcp.toFixed(0)} ms | LCP ${vitals.lcp.toFixed(0)} ms | ` +
    `JS ${jsKb.toFixed(0)} KB | long tasks ${vitals.longTasks}`,
  );

  expect(vitals.fcp, `FCP ${vitals.fcp.toFixed(0)} ms exceeds budget ${BUDGETS.fcpMs} ms`).toBeLessThan(BUDGETS.fcpMs);
  expect(vitals.lcp, `LCP ${vitals.lcp.toFixed(0)} ms exceeds budget ${BUDGETS.lcpMs} ms`).toBeLessThan(BUDGETS.lcpMs);
  expect(jsKb, `JS transferred ${jsKb.toFixed(0)} KB exceeds budget ${BUDGETS.jsKb} KB — something new loaded eagerly`).toBeLessThan(BUDGETS.jsKb);
  expect(vitals.longTasks, `${vitals.longTasks} long tasks exceed budget ${BUDGETS.longTasks}`).toBeLessThan(BUDGETS.longTasks);
});

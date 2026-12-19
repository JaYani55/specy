# 2026-12-19 — Test-Suite Cleanup, Route-Level Code Splitting & Performance Test Gates

## Summary

Assessed the full test suite (86 files / 774 tests / ~61 s), removed/stripped
pure **regex-on-source** tests, and fixed the root cause of the reported
"hydration and performance issues": the dashboard shipped a **single ~3.6 MB JS
chunk** because every page was statically imported in `src/App.tsx` (no
`React.lazy` anywhere). The SPA has no SSR, so true hydration mismatches
cannot occur — the perceived symptoms traced to the monolith bundle and its
parse/execute phase.

**Implemented in one pass (plan: [`../plans/frontend-performance-testing.md`](../plans/frontend-performance-testing.md)):**

- **Route-level code splitting** — all 49 pages + page-builder + schema-editor
  converted to `lazy()` with per-route `Suspense` (inside `ProtectedRoute`, so
  the `Layout` stays mounted while chunks load). Main chunk
  **3,632 KB → 1,049 KB** (gzip ~120 KB); login path transfers **302 KB JS**.
- **Layer 1 bundle budgets** — `tests/frontendBundleBudget.test.mjs` (runs in
  `npm test`, skips without a build): total/main/lazy-chunk ceilings,
  chunk-count floor, "no static page imports in App.tsx" wiring contract,
  TestLoader-absence guard. Ratchet policy documented in the file header.
- **Layer 2 component tests** — vitest + jsdom + Testing Library stack
  (`npm run test:ui`, `vitest.config.ts`, `tests/ui/setup.ts`). 7 tests:
  behavioral recreation of the deleted time-picker regression (popover stays
  open on repeated steps, closes on preset), `LoadingState` smoke renders,
  `NotFound` smoke render.
- **Layer 3 Playwright perf budgets** — `npm run test:perf` against the prod
  build (`vite preview`), API stubbed via route interception, 4× CPU throttle.
  Budgets: FCP < 2.5 s (measured 552 ms), LCP < 4 s (552 ms), JS < 400 KB
  (302 KB), long tasks < 30 (2).
- **Production hygiene** — dev-only `src/pages/TestLoader.tsx` deleted (route +
  path-set entries removed).

## Files Added

- `specs/plans/frontend-performance-testing.md` — plan (implemented status).
- `tests/frontendBundleBudget.test.mjs` — Layer 1 static bundle budgets.
- `vitest.config.ts`, `tests/ui/setup.ts` — component-test infrastructure.
- `tests/ui/timePicker.test.tsx`, `tests/ui/LoadingState.test.tsx`,
  `tests/ui/NotFound.test.tsx` — Layer 2 component tests.
- `playwright.config.ts`, `tests/perf/frontendPerfBudgets.spec.ts` — Layer 3
  browser perf budgets.

## Files Changed

- `src/App.tsx` — all page imports → `lazy()`; `LazyPage` Suspense wrapper for
  public routes; `/test-loader` route removed.
- `src/components/auth/ProtectedRoute.tsx` — owns the route `Suspense`
  boundary (`Layout` stays mounted during chunk loads).
- `src/components/events/time-picker.tsx` — German `aria-label`s on the
  icon-only trigger/stepper buttons (a11y + component-test targets).
- `src/components/ui/LoadingState.tsx` — message paragraph got
  `role="status"`/`aria-live="polite"` (screen-reader announced loading).
- `src/utils/forms.ts` — dropped `'test-loader'` from the path set.
- `package.json` — `test:ui` / `test:perf` scripts; devDeps: `vitest`, `jsdom`,
  `@testing-library/react`, `@testing-library/user-event`,
  `@testing-library/jest-dom`, `@testing-library/dom`, `@playwright/test`.
- `tests/objectVisibility.test.mjs`, `tests/revalidationDiagnostics.test.mjs`,
  `tests/previewSlugStructureValidation.test.mjs` — regex-on-source halves
  removed, logic tests kept.
- `specs/plans/README.md` — plan registered as implemented.

## Files Deleted

- `tests/timePicker.test.mjs`, `tests/eventEditDiagnostics.test.mjs`,
  `tests/productSequencePermissions.test.mjs` (pure regex-on-source).
- `src/pages/TestLoader.tsx` (dev demo page shipped to production).

## Impact Analysis

- **Database:** none.
- **Runtime:** route chunks now load on demand; `ProtectedRoute` renders a
  `Suspense` fallback instead of awaiting page code in the main chunk. No
  route paths changed; share/login routes unchanged. Plugin routes still ship
  in the main chunk (generated registry is static — follow-up F6).
- **API surface:** none.
- **Tests:** `npm test` 773 pass / 0 fail (incl. 6 bundle-budget gates, skip
  without a build); `npm run test:ui` 7 pass; `npm run test:perf` 1 pass;
  `npm run typecheck` + `npm run build` clean.
- **Follow-ups:** tracked in the plan §8 (budget ratchets, `manualChunks`,
  route smoke renders, provider defer, lazy plugin chunks, CI wiring).

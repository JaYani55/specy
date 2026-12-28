# Frontend Performance & Hydration Testing Plan

**Status:** ✅ **Implemented 2026-12-19** (Phases 1–3 + cleanup; open follow-ups in §8)
**Scope:** Test strategy for the React SPA (`src/`) with focus on bundle size,
startup/hydration-like latency, and rendering performance. Includes the
2026-12-19 test-suite cleanup (see [`../changes/2026-12-19-test-suite-cleanup-and-performance-test-plan.md`](../changes/2026-12-19-test-suite-cleanup-and-performance-test-plan.md)).

---

## 1. Diagnosis — what the "hydration and performance issues" actually are

The dashboard is a **pure client-side SPA** (`ReactDOM.createRoot` in
`src/main.tsx`, React 18.3, react-router 7). There is **no SSR and therefore no
true hydration step**. The symptoms users perceive as "hydration problems" are
startup-latency artifacts of the build and mount path (all **resolved or
covered** by this work unless noted):

| Symptom | Root cause (verified 2026-12-19) | Status |
|---|---|---|
| Long blank/spinner phase before the dashboard appears | **Monolithic bundle**: `App.tsx` statically imported all 49 pages / 122 routes into a single ~3.6 MB JS chunk — no `React.lazy` anywhere | ✅ **Fixed** — route-level `lazy()` + per-route `Suspense` (§5) |
| Splash spinner lingers | Splash removal + full-bundle parse/execute before first content paint | ✅ Main chunk reduced to ~1.05 MB (gzip ~120 KB); FCP 552 ms @4× CPU throttle |
| Slow interactions on heavy pages | Page builder / schema-editor / Tiptap / dnd-kit mounted eagerly via the shared chunk | ✅ Split into on-demand chunks (PageBuilderPage chunk loads only in the builder) |
| Provider fetch cascade | `DataProvider` queries are already gated (`enabled: !!user && !!activeTenantId`) and do not render-block children | ➖ Remaining defer-to-route-loaders work is follow-up F4 (§8) |

Implication: hydration-mismatch tests are intentionally absent — they become
relevant only if/when public delivery surfaces move to SSR (§7 note).

---

## 2. Test suite assessment (2026-12-19)

`npm test` = `node --test tests/**/*.test.mjs` (Node built-in runner).

- **64 files** import the real TS source and assert behavior — high value.
- **48 files** were regex-on-source (`readFileSync` + `assert.match`), testing
  implementation text instead of behavior: brittle on refactors, blind to
  broken behavior.
- **Zero frontend coverage** before this plan; no vitest/jsdom/playwright.

### Rule going forward

> New tests must assert **behavior against imported source**, never regexes
> against file text. Regex-on-source is acceptable only as a cross-file
> *wiring contract* where a runtime harness does not exist, and must carry a
> comment naming the behavior it locks.

---

## 3. Cleanup — executed 2026-12-19

### Deleted (pure regex-on-source, no behavioral value)

| Removed file | Why |
|---|---|
| `tests/timePicker.test.mjs` | Regex-matched JSX in `src/components/events/time-picker.tsx`. Behavior **recreated as a real interaction test**: `tests/ui/timePicker.test.tsx` |
| `tests/eventEditDiagnostics.test.mjs` | Regex-matched JSX in `EditEvent.tsx` / `RevalidationFeedback.tsx`. Zero-row-update error path → follow-up F5 (§8) |
| `tests/productSequencePermissions.test.mjs` | Regex-matched a GRANT statement inside one migration file |

### Stripped regex halves from mixed tests (logic kept)

- `tests/objectVisibility.test.mjs` — removed route/MCP regex test, kept
  `isPublicObjectReadable` gate-matrix tests.
- `tests/revalidationDiagnostics.test.mjs` — removed `schemas.ts` regex test,
  kept sanitization behavior tests.
- `tests/previewSlugStructureValidation.test.mjs` — removed migration-regex
  describe block, kept all validator behavior tests.

### Kept as documented wiring contracts (regex acceptable per §2 rule)

`frontendTargetReplacement.test.mjs`, `apiPatExchange.test.mjs`,
`schemaPaths.test.mjs`, `eventRegistrationCapacityBackfill.test.mjs` — these
lock cross-file contracts (MCP↔REST parity, migration backfill wiring) that no
runtime harness covers yet.

### Removed from production bundle

- `src/pages/TestLoader.tsx` (dev demo page) deleted, route removed from
  `App.tsx`, entry dropped from `src/utils/forms.ts` path set.
- Guarded against return by `tests/frontendBundleBudget.test.mjs`.

Historical change records referencing deleted tests stay untouched
(append-only per `specs/README.md` rule 4).

---

## 4. Test architecture (as implemented)

```
Layer 0  node:test logic tests            `npm test`    (~61 s, always)
Layer 1  node:test static bundle gates    `npm test`    (skips without dist/)
Layer 2  vitest + Testing Library + jsdom `npm run test:ui`  (~3 s)
Layer 3  Playwright perf budgets          `npm run test:perf` (needs prod build)
```

---

## 5. Phase 1 — bundle & code-splitting gates ✅

**`tests/frontendBundleBudget.test.mjs`** (runs in `npm test`; skips with a
clear reason when `dist/` is absent — fresh clones stay green):

| Gate | Budget (ratchet target) | Measured 2026-12-19 |
|---|---|---|
| Total JS across chunks | ≤ 3.7 MB (target ≤ 1.5 MB) | 3,584 KB / 145 chunks |
| Main (eager) chunk | ≤ 1.15 MB | 1,049 KB |
| Largest lazy chunk | ≤ 650 KB | PageBuilderPage 559 KB |
| Chunk count | ≥ 20 (splitting active) | 145 |
| `App.tsx` static page imports | only `./pages/NotFound` | ✓ |
| Test pages shipped | TestLoader absent | ✓ |

**Budget policy — ratchet, don't fork:** ceilings, not targets. When a real
number drops below a budget, lower the budget in the same commit; never raise
without measuring why it grew.

**Code-splitting refactor (`src/App.tsx`):**

- All page imports (incl. page-builder + schema-editor clusters) converted to
  `lazy(() => import(...))`.
- `ProtectedRoute` now owns the `Suspense` boundary → the `Layout` stays
  mounted while a page chunk loads (no full-page flash between routes).
- Public routes (login, register, OAuth, share pages) use a `LazyPage` wrapper
  with the same fallback.
- `NotFound` stays eager by design (tiny, catch-all).
- Plugin route components remain in the main chunk — the generated
  `src/plugins/registry.ts` imports plugin definitions statically; lazy plugin
  chunks need a `scripts/register-plugins.mjs` change (follow-up F6).

**Result:** main chunk **3,632 KB → 1,049 KB** (gzip ~120 KB); login path
transfers **302 KB JS** (measured, 4× CPU throttle — Playwright gate).

---

## 6. Phase 2 — component & render tests (vitest + jsdom) ✅

**Stack added:** `vitest`, `jsdom`, `@testing-library/react`,
`@testing-library/user-event`, `@testing-library/jest-dom`,
`@testing-library/dom`. **Config:** `vitest.config.ts` (separate from the
production vite config), setup in `tests/ui/setup.ts` (ResizeObserver /
PointerEvent / pointer-capture stubs for Radix). **Run:** `npm run test:ui`.

Implemented tests (`tests/ui/`):

1. **`timePicker.test.tsx`** — behavioral recreation of the deleted regex
   test: repeated hour/minute steps keep the popover open (the 2026-10-02
   regression), preset selection closes it. Icon-only buttons received German
   `aria-label`s (a11y + testability).
2. **`LoadingState.test.tsx`** — smoke-renders the Suspense fallback every
   lazy route shows; message paragraph got `role="status"`/`aria-live`.
3. **`NotFound.test.tsx`** — smoke-render of the only eagerly bundled page.

The message paragraph fix matters for the perceived "blank screen" class:
every lazy route now shows a stable, screen-reader-announced loading state.

---

## 7. Phase 3 — browser performance budgets (Playwright) ✅

**Stack added:** `@playwright/test` (+ `npx playwright install chromium` on
first run). **Config:** `playwright.config.ts` (serves the prod build via
`vite preview`, API stubbed via route interception for determinism).
**Run:** `npm run test:perf` — intended for nightly / pre-release.
**Spec:** `tests/perf/frontendPerfBudgets.spec.ts`.

| Metric (login path, 4× CPU throttle) | Budget (ratchet target) | Measured 2026-12-19 |
|---|---|---|
| FCP | < 2,500 ms | 552 ms |
| LCP | < 4,000 ms | 552 ms |
| JS transferred | < 400 KB (target ≤ 300 KB) | 302 KB |
| Long tasks (>50 ms) | < 30 | 2 |

**Hydration:** if/when public delivery surfaces (pages, forms, event pages)
gain an SSR/prerender path, add a hydration-mismatch guard here (render each
public route, assert zero `Hydration failed` / `did not match` console
errors). Until then §1 documents why this class of test is absent.

---

## 8. Open follow-ups

| ID | Item | Where |
|---|---|---|
| F1 | Ratchet bundle budgets down (total → ≤ 1.5 MB; main → ≤ 900 KB) | `tests/frontendBundleBudget.test.mjs` |
| F2 | `manualChunks` for the Tiptap/dnd-kit/Radix clusters | `vite.config.ts` |
| F3 | Smoke-render the main routes under vitest with mocked providers (catches blank-screen regressions automatically) | `tests/ui/` |
| F4 | Defer remaining provider fetches behind route-level loaders | `DataContext`/`ActiveWorkspaceContext` |
| F5 | Zero-row event-update error path as service test with mocked Supabase client (replaces deleted regex test) | `tests/` |
| F6 | Lazy plugin chunks — change `scripts/register-plugins.mjs` to emit dynamic imports; then lower the main-chunk budget | generated registry |
| F7 | Wire `test:ui` (per PR) and `test:perf` (nightly/pre-release) into CI | CI config |

---

## 9. Decisions taken

1. **Phases 1–3 all implemented** (was: proposal). Static gates run in the
   default `npm test`; component tests and Playwright are separate scripts so
   the default gate stays fast.
2. **Bundle budgets start at measured+headroom** and ratchet down — a budget
   that fails immediately gets deleted; one that ratchets changes behavior.
3. **Provider fetch cascade not refactored** — queries are already gated on
   workspace resolution; deeper defer is F4, not a risky rewrite.
4. **Plugin code stays in the main chunk for now** (generated registry is
   static) — tracked as F6.
5. **Regex-on-source cleanup stops at documented wiring contracts** (§3) —
   those tests lock cross-file contracts with no runtime harness.

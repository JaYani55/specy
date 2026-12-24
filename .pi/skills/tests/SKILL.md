---
name: tests
description: Quality gates and required tests to run before handing off any task in the Specy CMS repository. Use this skill whenever you changed code (frontend, API, edge functions, migrations, or scripts) and before declaring a task complete.
---

# Testing & Verification Before Handoff

This repo has **no working "it compiles, therefore it works" shortcut**:
`vite build` transpiles without type checking, and a bare `tsc --noEmit` is a
no-op (solution-style root `tsconfig.json` with `files: []`). A regression that
crashes a page at runtime (e.g. a ReferenceError from a half-applied edit) is
only caught by explicitly running the gates below. A blank/white screen in the
dashboard almost always means an uncaught runtime error in a component tree —
check for undefined identifiers first.

## Required gates (run all of them, in this order)

### 1. Typecheck — `npm run typecheck`

- Runs `tsc --noEmit -p tsconfig.app.json` (frontend `src/` **plus** plugin
  frontend pages pulled in via the generated `src/plugins/registry.ts`).
- Must exit **0**. Do not hand off with new type errors.
- Note: this gate is wired into `npm run build`, so a full build also enforces it.
- API variant: `npm run typecheck:api` (`tsconfig.node.json`, strict). The core
  `api/` is clean, but errors reported inside `plugins/*/api/**` come from the
  gitignored plugin workspace (separate repositories) and are **not** your
  responsibility to fix in this repo — verify the files *you* touched are clean.

### 2. Unit tests — `npm test`

- Runs `node --test tests/**/*.test.mjs` (Node's built-in runner, Node ≥ 24
  strips TS types natively, so tests can import `.ts` sources directly with an
  explicit `.ts` extension — no transpiler needed).
- All tests must pass. If you added or changed pure logic, **add tests** for it
  (see "When to add tests" below).

### 3. Full build — `npm run build`

- `prebuild` regenerates the plugin registries (`ensure-registry.mjs`), then
  typecheck runs, then `vite build`. Must succeed end to end.
- After building, `npm test` also runs the bundle-budget gates
  (`tests/frontendBundleBudget.test.mjs`): total/main/lazy-chunk ceilings,
  chunk-count floor, and the "App.tsx routes stay lazy" wiring contract.
  **Budget policy — ratchet, don't fork:** when a real number drops below a
  budget, lower the budget in the same commit; never raise a budget without
  measuring why it grew.

### 4. Migration order — when touching migrations

- **Whenever you add a migration to `scripts/lib/migration-order.mjs` (or edit
  any file in `migrations/`), `tests/coreMigrations.test.mjs` is part of
  `npm test` and must pass.** It enforces:
  - every ordered file exists in `migrations/` (no dangling entries),
  - no duplicates, `preamble.sql` first,
  - **dependency ordering**: any migration referencing `public.<table>` must
    have that table created in the same or an earlier migration (creators are
    derived from `CREATE TABLE` and `ALTER TABLE … RENAME TO`),
  - `storage.sql` stays last and only applies to the `supabase` provider.
- Place a new migration AFTER everything it references (tables, functions,
  types). If the test fails, the assertion message names the offending file
  and the missing table — move the migration (or its dependency), don't
  disable the test.

## When to add tests

**Behavior, not file text:** tests must import the real source and assert
behavior. Regex assertions against source/migration file text are only
acceptable as cross-file *wiring contracts* that no runtime harness covers,
and must carry a comment naming the locked behavior (e.g.
`tests/frontendTargetReplacement.test.mjs`). Frontend components go under
`tests/ui/` (vitest) instead — see "Component tests" below.

Add tests to `tests/*.test.mjs` (Node `node:test` + `node:assert/strict`) for:

- **Pure utility logic** you created or modified — validation rules, token/
  template rendering, normalization, formatting (e.g. `src/utils/**`,
  `api/lib/**`). Import the actual TS source, never copy-paste the logic into
  the test (copied logic can drift — the test would then verify the copy).
- **Behavior contracts** worth locking in: boundary values (min/max lengths),
  error classifications (e.g. Postgres error codes), sanitization/XSS rules,
  and cross-file consistency (e.g. "default templates only reference registered
  tokens").
- **Bug fixes**: first write a test that reproduces the bug (red), then fix
  (green). Keep the test as a regression guard.
- **Migration ordering**: every new entry in
  `scripts/lib/migration-order.mjs` is validated by `tests/coreMigrations.test.mjs`
  (see gate 4 above) — no extra test file needed, but make sure it passes.

Do not add tests for trivial JSX/markup, generated files
(`src/plugins/registry.ts`, `api/plugin-routes.ts`, …) or plugin-internal code
(plugins are separate repositories with their own repos/tests).

## If the page you touched renders in a browser

### Component tests — `npm run test:ui`

- Runs vitest + jsdom + Testing Library over `tests/ui/**/*.test.{ts,tsx}`
  (config: `vitest.config.ts`, Radix stubs in `tests/ui/setup.ts`).
- **Add a component test for any leaf component you change** with testable
  interaction/render behavior (import the real component; mock providers at
  the boundary — see `tests/ui/timePicker.test.tsx` for the pattern).
- New pages must stay lazy: never add static page imports to `src/App.tsx`
  (enforced by the bundle-budget test).

### Browser smoke test

Beyond the automated gates, smoke-test the affected flow with `npm run dev`
(frontend) / `npm run dev:api` (API): open the page, perform the primary action
(open modals, save forms, submit), and check the browser console for uncaught
errors. The build does **not** execute your code — runtime errors such as
referenced-but-undeclared variables, bad imports or hook-order violations only
surface here. Watch the Network tab: a lazy route chunk should load only when
its route is opened.

### Performance budgets — `npm run test:perf`

- Playwright against the prod build (`vite preview`, API stubbed, 4× CPU
  throttle); asserts FCP/LCP/JS-transfer/long-task budgets
  (`tests/perf/frontendPerfBudgets.spec.ts`). Requires `npm run build` first
  and `npx playwright install chromium` once.
- Run it when you add a heavy dependency, a new page, or touch the app shell —
  nightly/pre-release cadence otherwise. Same ratchet policy as the bundle
  budgets.

## Postgres tests — `npm run test:postgres` (optional, PAT-gated)

A separate test suite for assertions that need a **live Supabase project**
(RLS behaviour of real policies, views/functions, post-migration data shapes,
edge-function side effects, state-tracker behaviour).

- **Location:** `postgres-tests/*.test.mjs` at the repo root — **gitignored**
  (`/postgres-tests/`), so these tests are a local workspace and are never
  uploaded to git, never run in CI, and never gate another contributor's
  `npm test`. The `npm test` glob (`tests/**/*.test.mjs`) cannot pick them up.
- **Runner:** `npm run test:postgres` runs ALL tests; `npm run test:postgres --
  <name>` runs a single one (exact file name, suffix-less or unique substring).
  The `npm run setup` maintenance TUI has a **"Postgres tests (Supabase PAT)"**
  menu entry offering a single test or all.
- **PAT required:** the runner resolves a Supabase PAT (`SUPABASE_ACCESS_TOKEN`
  env var, otherwise masked prompt) and hands it to the child `node --test`
  process via the environment — never written to disk. Target project derives
  from `SUPABASE_URL` in `.env`.
- **Writing a test:** import the committed harness from inside the test file —
  `const db = await createPostgresTestDb()` from
  `scripts/lib/postgres-test-harness.mjs` → `{ projectRef, pat, query(sql) }`
  (Management API SQL, owner privileges, RLS does NOT apply, throttling/backoff
  included). `postgres-tests/connectivity.test.mjs` is the seeded reference
  example; `_`-prefixed files are local helpers excluded from discovery.
- **When to add / run them:** expected for changes touching migrations, RLS
  policies, SQL views/functions or the deployment-state tracker — run them
  explicitly as part of your verification, but they are never a handoff
  blocker (they depend on a live environment). Full contract:
  `specs/platform/postgres-tests.md`.
- Keep tests read-only by default; destructive experiments go into a throwaway
  schema, never against `public.*` production data.

## If you changed the API or edge functions

- `npm run dev:api` must start without errors.
- Endpoints you touched: exercise at least the happy path and one error path
  (e.g. invalid payload → 400) with curl or the MCP/API catalog.
- Edge functions (`functions/**`) are not covered by `tsc` gates — check them
  manually (deno check or a deployment smoke test) when you modify them.

## If you added a migration

- The migration must be idempotent (see AGENTS.md §5) and registered in
  `scripts/lib/migration-order.mjs` → `MIGRATION_ORDER_CORE` at the correct
  dependency position.
- Verify it runs twice without error against a local database when possible.

## Handoff checklist

1. `npm run typecheck` → exit 0
2. `npm test` → all green (after `npm run build`, this includes the bundle-budget gates)
3. `npm run build` → succeeds
4. `npm run test:ui` → all green; component tests added for touched components
5. Dev smoke test of every user-visible flow you touched
6. `npm run test:perf` when the bundle or the app shell was touched
7. Change documented in `specs/changes/YYYY-MM-DD-<description>.md`; feature
   docs updated in the matching `specs/` folder
8. Report honestly in the handoff which gates you ran and what you could not
   verify (e.g. live mail delivery, provider-dependent behavior)

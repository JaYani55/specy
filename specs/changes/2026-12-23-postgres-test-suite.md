# 2026-12-23 — Postgres test suite (PAT-gated, gitignored)

## Summary

New test suite **"Postgres tests"** for integration tests that require a live
Supabase project and a personal access token (PAT): RLS behaviour of real
policies, views/functions, post-migration data shapes, deployment-state
behaviour. The suite lives in the gitignored `postgres-tests/` folder at the
repo root (local workspace, never committed, never part of `npm test`/CI) and
is executed explicitly via `npm run test:postgres` or the `npm run setup`
maintenance TUI (single test or all).

Infra only in this change: runner, harness library, gitignore entry, npm
script, setup-TUI menu wiring, a seeded connectivity smoke test (gitignored)
and documentation. No application/runtime behaviour changed.

## Files Added

| File | Committed | Purpose |
|---|---|---|
| `scripts/lib/postgres-test-harness.mjs` | yes | Suite infrastructure: discovery (`postgres-tests/*.test.mjs`, flat, `_`-prefixed helpers ignored), selection resolution (exact / suffix-less / unique substring / `all`, actionable errors), test-side `createPostgresTestDb()` client factory (PAT fail-fast, `query()` over the shared Management API SQL client). |
| `scripts/run-postgres-tests.mjs` | yes | CLI runner: resolves selection + PAT (`createPatDb()`), spawns `node --test` with the PAT in the child environment, propagates the exit code. |
| `tests/postgresTestHarness.test.mjs` | yes | Unit tests for discovery + selection resolution against temp directories (no PAT needed) — 6 tests. |
| `postgres-tests/connectivity.test.mjs` | **no** (gitignored) | Seeded smoke test + reference example for the harness pattern (`select 1`, `version()`). |
| `specs/platform/postgres-tests.md` | yes | Full contract: location, runner, PAT flow, SQL access, authoring rules, TUI integration, test-layer matrix. |

## Files Changed

| File | Change |
|---|---|
| `.gitignore` | Added `/postgres-tests/` (PAT-gated local-only workspace). |
| `package.json` | Added `"test:postgres": "node scripts/run-postgres-tests.mjs"`. |
| `scripts/setup.mjs` | New maintenance-menu entry **"Postgres tests (Supabase PAT)"** with a submenu (single test file or "All tests"); delegates to the runner; empty-suite guidance instead of failure. |
| `specs/platform/README.md` | Registered `postgres-tests.md`. |
| `specs/platform/unified-setup-tui.md` | Documented the new TUI menu action and the new `scripts/lib/postgres-test-harness.mjs` module. |
| `.pi/skills/tests/SKILL.md` | New section "Postgres tests — `npm run test:postgres` (optional, PAT-gated)": location/gitignore contract, single/all execution, PAT flow, authoring pattern, when to add/run them. |

## Impact Analysis

- **Database:** none — no migrations; the runner only validates connectivity
  (`select 1`). Test files must stay read-only against `public.*` by convention.
- **Runtime (Worker/API):** none — tooling only.
- **API surface:** none.
- **CI / `npm test`:** unaffected — the suite is outside the
  `tests/**/*.test.mjs` glob and requires a PAT by design. The harness unit
  tests (`tests/postgresTestHarness.test.mjs`) ARE part of `npm test` and run
  PAT-free against temp directories.

## Verification

- `node --test tests/postgresTestHarness.test.mjs` → 6/6 pass.
- `node scripts/run-postgres-tests.mjs --help` → correct discovery (reports the
  unknown selection with the available suite listing).
- Live PAT run + TUI menu flow: **not verified in this session** (requires the
  developer's Supabase PAT) — expected to be exercised on first real use; the
  seeded `connectivity.test.mjs` is the intended first smoke run.

# Postgres Tests — PAT-gated live-database test suite

Some verification work cannot run in `npm test`: assertions against a **live
Supabase project** (RLS behaviour of real policies, materialized views, actual
data shapes after migrations, edge-function side effects, …). Those tests need
a Supabase personal access token (PAT), project-owner SQL privileges and a
project whose state no contributor can guarantee for another — so they live in
a **gitignored local workspace** and are run explicitly, never in CI.

| Aspect | Contract |
|---|---|
| Location | `postgres-tests/*.test.mjs` at the repo root (flat; the folder is gitignored via `/postgres-tests/`) |
| Runner | `npm run test:postgres` (all) · `npm run test:postgres -- <name>` (single) · `npm run setup` → menu entry **"Postgres tests"** (interactive single/all choice) |
| Test framework | Node's built-in `node:test` + `node:assert/strict` (same as `tests/`) |
| Authentication | Supabase PAT, resolved by the shared `resolvePat()` flow: process environment first, then user-managed gitignored `.env.local` / `.env` (`SUPABASE_ACCESS_TOKEN`), otherwise a masked interactive prompt. The runner passes it to the child `node --test` process **through the environment only and never writes the PAT itself**. A user-managed `.env` remains local and gitignored |
| Target project | Derived from `SUPABASE_URL` / `VITE_SUPABASE_URL` (same `.env` as all other tooling) |
| SQL access | Management API (`scripts/lib/remote-sql.mjs` → `runSqlQuery`) — project-owner privileges, **RLS does not apply**, 429/5xx retry with backoff included |
| `npm test` isolation | The suite is outside `tests/`, so the `npm test` glob (`tests/**/*.test.mjs`) never picks it up — CI and contributor runs stay PAT-free |

## Files

| File | Committed | Purpose |
|---|---|---|
| `scripts/lib/postgres-test-harness.mjs` | yes | Infrastructure: `POSTGRES_TESTS_DIR`, `listPostgresTests()` (discovery, suffix filter, `_`-prefixed helpers ignored), `resolvePostgresTestSelection()` (exact / suffix-less / unique-substring matching, `null`/`'all'` = everything, actionable errors), `createPostgresTestDb()` (test-side client factory). Unit-tested by `tests/postgresTestHarness.test.mjs`. |
| `scripts/run-postgres-tests.mjs` | yes | CLI runner (`npm run test:postgres`): resolves the selection, resolves/validates the PAT (`createPatDb()` → fail-fast `select 1`), then spawns `node --test <files>` with the PAT in the child environment and propagates the exit code. |
| `postgres-tests/*.test.mjs` | **no** (gitignored) | The actual test files — local workspace, project-specific. `connectivity.test.mjs` is the seeded smoke test and reference example. |
| `postgres-tests/_*.mjs` | **no** (gitignored) | Local shared helpers; the `_` prefix keeps them out of discovery. |

## Writing a test

```js
// postgres-tests/<topic>.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresTestDb } from '../scripts/lib/postgres-test-harness.mjs';

test('<behaviour under test>', async () => {
  const db = await createPostgresTestDb();          // { projectRef, pat, query(sql) }
  const rows = await db.query('select …');          // array of row objects
  assert.equal(rows?.[0]?.column, expected);
});
```

Rules:

- `createPostgresTestDb()` fails fast with an actionable message when invoked
  outside the runner (e.g. direct `node --test postgres-tests/foo.test.mjs`
  without a PAT) — tests never need their own PAT plumbing.
- File names must end in `.test.mjs` (discovery convention) and must not start
  with `_` (reserved for helpers).
- Keep tests **read-only by default**; destructive experiments belong in a
  disposable throwaway schema, never against `public.*` production data.
- Do not assert on secrets (PATs, service keys) or echo them in failure output.

## Setup TUI integration

`npm run setup` → **"Postgres tests (Supabase PAT)"** opens a submenu listing
every discovered test file plus an **"All tests"** entry. The PAT resolved at
TUI start is retained in-memory (`SUPABASE_ACCESS_TOKEN`) and reused by the
runner subprocess. When the suite folder is empty or absent, the menu reports
how to bootstrap it instead of failing.

## Relationship to other test layers

| Layer | Runs against | Gate |
|---|---|---|
| `npm test` (`tests/*.test.mjs`) | pure logic, file fixtures | required before every handoff (see `.pi/skills/tests`) |
| `npm run test:ui` (`tests/ui/`) | jsdom component tree | required for touched components |
| `npm run test:perf` | prod build, Playwright | bundle/app-shell changes |
| **`npm run test:postgres`** (`postgres-tests/`) | **live Supabase project (PAT)** | optional, explicit, never a handoff blocker — but **expected** for changes to migrations, RLS policies, views/functions, or state-tracker behaviour |

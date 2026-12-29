/**
 * postgres-test-harness.mjs — infrastructure for the gitignored Postgres test
 * suite (`postgres-tests/` at the repo root).
 *
 * Postgres tests are integration tests that run against a **live Supabase
 * project** and therefore require a Supabase personal access token (PAT).
 * They are kept OUT of git (`/postgres-tests/` is gitignored) because they
 * encode project-specific live-database expectations and must never gate
 * CI or another contributor's `npm test` run.
 *
 * Contract (full docs: specs/platform/postgres-tests.md):
 *   - Location:  `postgres-tests/*.test.mjs` (flat, Node `node:test` style).
 *   - Runner:    `npm run test:postgres` (all) or
 *                `npm run test:postgres -- <name-substring>` (single) or the
 *                `npm run setup` TUI menu entry "Postgres tests".
 *   - PAT:       resolved by the runner via the shared `resolvePat()` flow
 *                (process env, user-managed gitignored .env.local/.env, or
 *                masked prompt) and handed to the child `node --test` process
 *                through the environment. The runner never writes the PAT itself.
 *   - In tests:  `const db = await createPostgresTestDb()` → `{ projectRef,
 *                pat, query(sql) }`. `query()` uses the shared Management API
 *                SQL client (owner privileges, RLS does not apply, 429/5xx
 *                backoff included).
 *
 * The runner is the ONLY supported entry point: it guarantees the PAT is
 * present before spawning tests, so tests can fail fast instead of skipping.
 */

import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { ROOT } from './env.mjs';
import { extractProjectRef, getSupabaseUrl, runSqlQuery } from './remote-sql.mjs';

/** Gitignored directory holding the Postgres test files. */
export const POSTGRES_TESTS_DIR = join(ROOT, 'postgres-tests');

/** Suffix every Postgres test file must use (discovery convention). */
export const POSTGRES_TEST_SUFFIX = '.test.mjs';

/**
 * Discover Postgres test files in the gitignored suite directory.
 * Flat listing (no recursion), sorted alphabetically, suffix-filtered.
 *
 * @param {string} [dir] Override the suite directory (unit tests only).
 * @returns {string[]} test file names (not paths), e.g. `['connectivity.test.mjs']`
 */
export function listPostgresTests(dir = POSTGRES_TESTS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(POSTGRES_TEST_SUFFIX) && !e.name.startsWith('_'))
    .map((e) => e.name)
    .sort();
}

/**
 * Resolve a CLI/menu selection against the discovered tests.
 *
 * Accepts an exact file name (`connectivity.test.mjs`), a name without
 * suffix (`connectivity`) or a unique substring (`conn`). `null`/`'all'`
 * selects every test.
 *
 * @param {string|null} selection raw selection argument
 * @param {string} [dir] Override the suite directory (unit tests only).
 * @returns {{ tests: string[], all: boolean }}
 * @throws Error on empty suite, unknown or ambiguous selections.
 */
export function resolvePostgresTestSelection(selection, dir = POSTGRES_TESTS_DIR) {
  const tests = listPostgresTests(dir);
  if (!selection || selection === 'all') {
    if (tests.length === 0) {
      throw new Error(`No Postgres tests found in ${dir} — create *.test.mjs files (see specs/platform/postgres-tests.md).`);
    }
    return { tests, all: true };
  }

  const exact = tests.find((t) => t === selection || t === `${selection}${POSTGRES_TEST_SUFFIX}`);
  if (exact) return { tests: [exact], all: false };

  const matches = tests.filter((t) => t.includes(selection));
  if (matches.length === 1) return { tests: [matches[0]], all: false };
  if (matches.length > 1) {
    throw new Error(`Ambiguous Postgres test selection "${selection}" — matches: ${matches.join(', ')}`);
  }
  throw new Error(`No Postgres test matching "${selection}" — available: ${tests.join(', ')}`);
}

/**
 * Test-side DB client factory. Called INSIDE Postgres test files; the runner
 * guarantees SUPABASE_ACCESS_TOKEN is set before tests execute.
 *
 * Fails fast with an actionable message instead of silently skipping when
 * invoked outside the runner (direct `node --test postgres-tests/…`).
 *
 * @returns {Promise<{ projectRef: string, pat: string, query: (sql: string) => Promise<any> }>}
 */
export async function createPostgresTestDb() {
  const pat = process.env.SUPABASE_ACCESS_TOKEN ?? '';
  if (pat.trim().length < 10) {
    throw new Error(
      'SUPABASE_ACCESS_TOKEN is not set — run Postgres tests via `npm run test:postgres` or the `npm run setup` menu, which resolve the PAT first.',
    );
  }
  const projectRef = extractProjectRef(getSupabaseUrl());
  if (!projectRef) {
    throw new Error('SUPABASE_URL not configured — Postgres tests need a target project (see .env).');
  }
  // Fail fast on a bad PAT/ref before any test body runs.
  await runSqlQuery(projectRef, pat, 'select 1');
  return {
    projectRef,
    pat,
    query: (sql) => runSqlQuery(projectRef, pat, sql),
  };
}

#!/usr/bin/env node
/**
 * scripts/run-postgres-tests.mjs — npm run test:postgres
 *
 * Runner for the gitignored Postgres test suite (`postgres-tests/` at the
 * repo root): integration tests that need a live Supabase project and a
 * personal access token (PAT). Not part of `npm test` / CI by design.
 *
 * Usage:
 *   npm run test:postgres                    → run ALL Postgres tests
 *   npm run test:postgres -- connectivity    → run a single test
 *                                              (exact name, suffix-less or
 *                                              unique substring)
 *   npm run setup → "Postgres tests"         → interactive single/all choice
 *
 * The PAT is resolved via the shared flow (process env, user-managed
 * gitignored .env.local/.env, or masked interactive prompt) and only ever
 * passed to the child `node --test` process through the environment. The
 * runner never writes the PAT itself. Full contract: specs/platform/postgres-tests.md
 */

import { spawnSync } from 'child_process';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { createPatDb } from './lib/remote-sql.mjs';
import { POSTGRES_TESTS_DIR, resolvePostgresTestSelection } from './lib/postgres-test-harness.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

async function main() {
  const selection = process.argv[2] ?? null;

  let resolved;
  try {
    resolved = resolvePostgresTestSelection(selection);
  } catch (e) {
    console.error(`✗  ${e.message}`);
    process.exitCode = 1;
    return;
  }

  // Resolve (or prompt for) the PAT up-front so tests can assume it exists.
  const db = await createPatDb();
  if (!db) {
    console.error('✗  No Supabase PAT available — Postgres tests cannot run.');
    process.exitCode = 1;
    return;
  }
  process.env.SUPABASE_ACCESS_TOKEN = db.pat;

  console.log(`\n▶  Postgres tests (${resolved.all ? 'all' : 'single'}): ${resolved.tests.join(', ')}`);
  console.log(`   target project: ${db.projectRef}\n`);

  const res = spawnSync(
    process.execPath,
    ['--test', ...resolved.tests.map((t) => join(POSTGRES_TESTS_DIR, t))],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, SUPABASE_ACCESS_TOKEN: db.pat },
    },
  );

  process.exitCode = res.status ?? 1;
}

await main();

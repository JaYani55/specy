#!/usr/bin/env node
/**
 * sync-core-hooks.mjs — npm run hooks:sync
 *
 * Core Hooks Registry maintenance (specs/platform/core-hooks-registry.md).
 *
 * Modes:
 *   (default)        Backfill: parse the annotated hook constants across ALL
 *                    of src/ + api/ + plugins/ (each plugin's src/api trees)
 *                    and sync them into
 *                    public.core_hooks in one transaction (idempotent upsert
 *                    + per-provider pruning of stale rows whose target no
 *                    longer exists in code — survives hook renames/retirements
 *                    without ever wiping another provider's rows). Requires a
 *                    Supabase PAT.
 *   --check          Consistency check against the database: missing rows,
 *                    stale rows, field drift AND contract breaking changes
 *                    (schema changed without a contract_version bump) exit
 *                    non-zero. Read-only.
 *   --lint           No database: namespace ownership, dispatch call sites
 *                    (no unregistered literals, wired ⇒ dispatched within the
 *                    provider's own tree), runtime contracts (tier1/tier2
 *                    targets ⇒ slot/action + JSON Schema) and safe-schema
 *                    checks.
 *                    Exit non-zero on violations.
 *
 * The lint mode is also run automatically on predev/prebuild (see
 * scripts/ensure-registry.mjs); the backfill runs in scripts/setup.mjs after
 * the migration step.
 */

import { parseCoreHookDefinitions, lintCoreHooks, readAllHookSources, discoverPluginSlugs, buildCoreHooksUpsertSql, diffCoreHooksRegistry, detectBreakingContractChanges } from './lib/core-hooks.mjs';
import { backfillEdgeDbFeatureRegistry } from './lib/edge-db-feature-backfill.mjs';
import { createPatDb, patQuery, getSupabaseUrl } from './lib/remote-sql.mjs';

const c = { reset:'\x1b[0m', bold:'\x1b[1m', red:'\x1b[31m', green:'\x1b[32m', yellow:'\x1b[33m', cyan:'\x1b[36m', dim:'\x1b[2m' };
const log = (...a) => console.log(...a);
const info = (m) => log(`${c.cyan}i${c.reset}  ${m}`);
const okMsg = (m) => log(`${c.green}✓${c.reset}  ${m}`);
const warn = (m) => log(`${c.yellow}!${c.reset}  ${m}`);
const fail = (m) => log(`${c.red}✗${c.reset}  ${m}`);

const args = process.argv.slice(2);
const mode = args.includes('--check') ? 'check' : args.includes('--lint') ? 'lint' : 'sync';

function parseAndLint() {
  const sources = readAllHookSources();
  const { definitions, errors } = parseCoreHookDefinitions(sources);

  for (const error of errors) {
    fail(`${error.file}: ${error.target} — ${error.message}`);
  }

  const issues = lintCoreHooks(sources, definitions);
  for (const issue of issues) {
    fail(`${issue.file} [${issue.rule}] ${issue.message}`);
  }

  if (errors.length > 0 || issues.length > 0) {
    fail(`Core hook registry inconsistent — ${errors.length} parse error(s), ${issues.length} lint violation(s).`);
    return null;
  }

  return definitions;
}

async function requireDb() {
  const supabaseUrl = getSupabaseUrl();
  if (!supabaseUrl) {
    fail('SUPABASE_URL not found in .env — cannot reach the database.');
    process.exitCode = 1;
    return null;
  }
  const db = await createPatDb();
  if (!db) {
    fail('No Supabase PAT — the hooks registry sync requires project-owner SQL access.');
    process.exitCode = 1;
    return null;
  }
  return db;
}

async function main() {
  log('');
  log(`${c.bold}Core Hooks Registry — ${mode === 'check' ? 'consistency check' : mode === 'lint' ? 'dispatch lint' : 'backfill'}${c.reset}`);

  const definitions = parseAndLint();
  if (!definitions) {
    process.exitCode = 1;
    return;
  }

  const wired = definitions.filter((d) => d.status === 'wired').length;
  const unwired = definitions.filter((d) => d.status === 'unwired').length;
  const declared = definitions.filter((d) => d.status === 'declared').length;
  const runtimeExposed = definitions.filter((d) => (d.runtime_tiers ?? []).some((t) => t !== 'build_time')).length;
  const providers = [...new Set(definitions.map((d) => d.provider ?? 'core'))];
  okMsg(`${definitions.length} hook target(s) parsed from code — ${wired} wired, ${unwired} unwired, ${declared} declared; ${runtimeExposed} runtime-exposed; providers: ${providers.join(', ')}.`);

  if (mode === 'lint') return;

  const db = await requireDb();
  if (!db) return;

  if (mode === 'check') {
    let rows;
    try {
      rows = await patQuery(db, 'SELECT target, scope, kind, status, description, dispatch_point, context_type, source_file, provider, runtime_tiers, contract_version, contract_schema, required_entitlement, deprecated_since FROM public.core_hooks;');
    } catch (e) {
      fail(`Could not read public.core_hooks (${e.message}). Did the 202612200001/2 migrations run?`);
      process.exitCode = 1;
      return;
    }
    const breaking = detectBreakingContractChanges(definitions, rows);
    if (breaking.length > 0) {
      for (const entry of breaking) fail(entry);
      fail('Contract breaking changes detected — bump contract_version in the annotation.');
      process.exitCode = 1;
      return;
    }
    const drift = diffCoreHooksRegistry(definitions, rows);
    if (drift.length > 0) {
      for (const entry of drift) fail(entry);
      fail(`Database registry drifted from code (${drift.length} finding(s)) — run "npm run hooks:sync" to backfill.`);
      process.exitCode = 1;
      return;
    }
    okMsg(`Database registry is in sync with code (${rows.length} row(s)).`);
    return;
  }

  try {
    const activeProviders = ['core', ...discoverPluginSlugs()];
    await patQuery(db, buildCoreHooksUpsertSql(definitions, activeProviders));
    okMsg(`Synced ${definitions.length} hook target(s) into public.core_hooks (upsert + per-provider pruning across ${activeProviders.join(', ')}).`);
  } catch (e) {
    fail(`Backfill failed (${e.message}). Did the 202612200001/2 migrations run?`);
    process.exitCode = 1;
    return;
  }

  const rows = await patQuery(db, 'SELECT count(*)::int AS count FROM public.core_hooks;');
  okMsg(`Registry now holds ${rows?.[0]?.count ?? definitions.length} target(s).`);

  // ── Hook-driven plugin registries (declarative backfill from hook manifests)
  // Graceful: a missing registry table (plugin migrations not applied) skips
  // with a warning — never fails the hooks:sync run.
  try {
    const featureBackfill = await backfillEdgeDbFeatureRegistry(patQuery, db, { log: (m) => log(m) });
    if (featureBackfill.skipped) {
      warn('Edge-DB feature registry backfill skipped (registry table missing — apply the plugin migrations first).');
    } else {
      okMsg(`Edge-DB feature registry: ${featureBackfill.synced} feature(s) backfilled from the hook manifests${featureBackfill.warnings > 0 ? ` (${featureBackfill.warnings} warning(s))` : ''}.`);
    }
  } catch (e) {
    warn(`Edge-DB feature registry backfill failed (${e.message}) — core hooks are synced; re-run "npm run hooks:sync" after applying the plugin migrations.`);
  }
}

await main();

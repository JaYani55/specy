#!/usr/bin/env node
/**
 * edge-db-feature-backfill.mjs — plugin Edge-DB feature registry backfill.
 *
 * Hooks-driven registries need a backfill path like hooks:sync itself: the
 * runtime collector (api/lib/edgeDbFeatureHooks.ts) is the live source of
 * truth, but the discoverable registry table (pluradash.edge_db_features)
 * must ALSO be populated without a Worker round-trip — from the DECLARATIVE
 * hook manifest instead:
 *
 *   plugins/<slug>/plugin.json → hook_metadata[] entry with
 *     target: 'edgeDb.features' and a `registryPayload` object:
 *       migrationsDir — folder with the bundled D1 migration files
 *       features[]    — { key, category, label, description, defaultEnabled,
 *                       locked, untickWarning, migrations: [name, ...] }
 *
 * Migration SQL is resolved from the plugin's `migrationsDir`/*.sql by
 * migration name (0001_specy_baseline → edge-db-migrations/0001_specy_baseline.sql).
 * Missing files or malformed declarations fail the backfill with a
 * plugin-referenced error (fail-closed, same discipline as binding intents).
 *
 * GRACEFUL DEGRADATION (backfill-script rule, see
 * specs/platform/core-hooks-registry.md): when the registry table does not
 * exist yet (plugin migrations not applied → SQLSTATE 42P01 / PostgREST
 * PGRST205), the backfill is SKIPPED with a warning — it never fails the
 * whole hooks:sync run and never leaves partial rows behind. Re-run after
 * the migrations are applied.
 *
 * Idempotent: upsert per (plugin_id, feature_key) + per-provider prune.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { ROOT } from './core-hooks.mjs';

const FEATURE_TARGET = 'edgeDb.features';

/** SQLSTATE / PostgREST codes meaning "table does not exist (yet)". */
export function isMissingRelationError(message = '') {
  return /\b42P01\b/.test(message) || /PGRST205\b/.test(message) || /Could not find the table/i.test(message);
}

function readPluginManifests(root = ROOT) {
  const pluginsDir = join(root, 'plugins');
  if (!existsSync(pluginsDir)) return [];
  const manifests = [];
  for (const slug of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue;
    const manifestPath = join(pluginsDir, slug.name, 'plugin.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifests.push({ slug: slug.name, dir: join(pluginsDir, slug.name), manifest });
    } catch {
      // Malformed manifest — the registry linter reports it elsewhere.
    }
  }
  return manifests;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'null';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function jsonLiteral(value) {
  return sqlLiteral(JSON.stringify(value));
}

/**
 * Collect all Edge-DB feature declarations from the plugin manifests.
 * Returns { contributions, errors } — errors are fail-closed findings.
 */
export function collectEdgeDbFeatureDeclarations(root = ROOT) {
  const contributions = [];
  const errors = [];
  for (const { slug, dir, manifest } of readPluginManifests(root)) {
    const hooks = manifest?.hook_metadata ?? [];
    for (const hook of hooks) {
      if (hook.target !== FEATURE_TARGET) continue;
      const declaration = hook.registryPayload;
      if (!declaration || !Array.isArray(declaration.features)) {
        errors.push(`${slug}/plugin.json: hook '${hook.key}' declares target '${FEATURE_TARGET}' without a registryPayload declaration object.`);
        continue;
      }
      const migrationsDir = join(dir, declaration.migrationsDir ?? 'edge-db-migrations');
      if (!existsSync(migrationsDir)) {
        errors.push(`${slug}/plugin.json: registryPayload.migrationsDir '${declaration.migrationsDir}' does not exist.`);
        continue;
      }
      const features = [];
      for (const feature of declaration.features) {
        if (!feature.key?.startsWith(`${slug}.`)) {
          errors.push(`${slug}/plugin.json: feature key '${feature.key}' violates namespace ownership (must start with '${slug}.').`);
          continue;
        }
        const migrations = [];
        let invalid = false;
        for (const name of feature.migrations ?? []) {
          const file = join(migrationsDir, `${name}.sql`);
          if (!existsSync(file)) {
            errors.push(`${slug}/plugin.json: feature '${feature.key}' references migration '${name}' — ${migrationsDir}/${name}.sql not found.`);
            invalid = true;
            continue;
          }
          migrations.push({ name, sql: readFileSync(file, 'utf8').replace(/\r\n/g, '\n') });
        }
        if (invalid) continue;
        features.push({
          pluginId: slug,
          featureKey: feature.key,
          category: feature.category,
          label: feature.label ?? feature.key,
          description: feature.description ?? '',
          defaultEnabled: feature.defaultEnabled === true,
          locked: feature.locked === true,
          untickWarning: feature.untickWarning ?? null,
          migrations,
        });
      }
      if (features.length > 0) contributions.push({ pluginId: slug, features });
    }
  }
  return { contributions, errors };
}

/** Upsert + per-provider prune SQL for one provider's contribution. */
export function buildFeatureRegistryUpsertSql(contribution) {
  const statements = [
    `delete from pluradash.edge_db_features where plugin_id = ${sqlLiteral(contribution.pluginId)};`,
  ];
  for (const feature of contribution.features) {
    statements.push(
      [
        'insert into pluradash.edge_db_features',
        '  (plugin_id, feature_key, category, label, description, default_enabled, locked, untick_warning, migrations)',
        'values (',
        `    ${sqlLiteral(contribution.pluginId)}, ${sqlLiteral(feature.featureKey)}, ${sqlLiteral(feature.category)},`,
        `    ${sqlLiteral(feature.label)}, ${sqlLiteral(feature.description)},`,
        `    ${feature.defaultEnabled}, ${feature.locked}, ${jsonLiteral(feature.untickWarning)},`,
        `    ${jsonLiteral(feature.migrations)}::jsonb`,
        '  )',
        'on conflict (plugin_id, feature_key) do update set',
        '  category = excluded.category, label = excluded.label, description = excluded.description,',
        '  default_enabled = excluded.default_enabled, locked = excluded.locked,',
        '  untick_warning = excluded.untick_warning, migrations = excluded.migrations,',
        '  updated_at = now();',
      ].join('\n'),
    );
  }
  return statements.join('\n');
}

/**
 * Run the backfill against the PAT database. Graceful: a missing registry
 * table (plugin migrations not applied) skips with a warning instead of
 * failing the hooks:sync run.
 * @returns {Promise<{ synced: number, skipped: boolean, warnings: number }>}
 */
export async function backfillEdgeDbFeatureRegistry(patQuery, db, { log = () => {} } = {}) {
  const { contributions, errors } = collectEdgeDbFeatureDeclarations();
  let warnings = errors.length;
  for (const error of errors) log(`!  ${error}`);
  if (contributions.length === 0) {
    log('i  No Edge-DB feature declarations in the hook manifests — nothing to backfill.');
    return { synced: 0, skipped: false, warnings };
  }

  // Probe first: a missing table skips the whole backfill (graceful).
  try {
    await patQuery(db, 'select 1 from pluradash.edge_db_features limit 1;');
  } catch (error) {
    if (isMissingRelationError(String(error?.message ?? error))) {
      log('!  pluradash.edge_db_features does not exist yet — Edge-DB feature registry backfill SKIPPED. Apply the plugin migrations (038/039) first, then re-run "npm run hooks:sync".');
      return { synced: 0, skipped: true, warnings };
    }
    throw error;
  }

  let synced = 0;
  for (const contribution of contributions) {
    await patQuery(db, buildFeatureRegistryUpsertSql(contribution));
    synced += contribution.features.length;
    log(`✓  Edge-DB feature registry backfilled for ${contribution.pluginId} (${contribution.features.length} feature(s), per-provider pruned).`);
  }
  return { synced, skipped: false, warnings };
}

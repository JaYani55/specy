/**
 * Edge-DB Feature Hooks
 *
 * Extensibility surface for managed Edge-DBs: plugins contribute features
 * (toggable capability bundles with their own bundled D1 migrations) to the
 * Edge-DB create dialog. Core provides ONLY the hook mechanism and the
 * collector — the feature semantics, the provisioning engine and the
 * consuming routes live in the owning plugin (PluraDash, EUPL §4).
 *
 * Consumers: the PluraDash Edge-DB routes mount `GET /features` (create-modal
 * option list, German copy) and validate the posted feature selection
 * fail-closed before provisioning. A plugin contributes migrations as inline
 * bundled SQL strings (imported raw via the wrangler Text rule) — Core never
 * executes or interprets them.
 */

import { getRegisteredApiPluginHooks } from '../plugin-hooks';

// ─── Hook Target ─────────────────────────────────────────────────────────────

/**
 * Core hook target: `edgeDb.features`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/edgeDbFeatureHooks.ts collectEdgeDbFeatures() — called by
 *   the Edge-DB routes (feature listing for the create dialog) and by the
 *   provisioning/migrate engine when selecting bundled D1 migrations
 * Context: EdgeDbFeatureContext — { contributions: EdgeDbFeatureContribution[] }
 *   where each contribution is { pluginId, features: EdgeDbFeatureDescriptor[] }
 *   with feature keys NAMESPACED to the contributing plugin (`<pluginId>.*`,
 *   same ownership discipline as hook targets — enforced fail-closed in the
 *   collector).
 *
 * Plugins extend the Edge-DB with their own features + migrations without
 * touching the owning plugin's code; the collector materializes contributions
 * into pluradash.edge_db_features (extensible registry with plugin_id).
 */
export const EDGE_DB_FEATURES_HOOK = 'edgeDb.features';

/** Valid feature categories (drives the modal grouping; German labels in UI). */
export const EDGE_DB_FEATURE_CATEGORIES = ['content', 'authentication', 'custom'] as const;
export type EdgeDbFeatureCategory = (typeof EDGE_DB_FEATURE_CATEGORIES)[number];

/** Bundled D1 migration contributed with a feature (raw SQL, applied by the consumer). */
export interface EdgeDbFeatureMigration {
  /** Ordered migration version — deduped across features, applied ascending. */
  version: number;
  /** Stable migration name (recorded in the Edge-DB's `_specy_migrations`). */
  name: string;
  /** Raw bundled SQL (D1/SQLite dialect). */
  sql: string;
}

export interface EdgeDbFeatureDescriptor {
  /** Namespaced feature key: `<pluginId>.<key>` (e.g. `pluradash.pages`). */
  key: string;
  category: EdgeDbFeatureCategory;
  /** German display label (dashboard copy is German per house rules). */
  label: string;
  /** German description shown in the modal. */
  description: string;
  /** Pre-ticked in the create dialog. */
  defaultEnabled: boolean;
  /** Always-on features: the dialog pins them ticked and un-tickable. */
  locked: boolean;
  /** German warning shown when the user unticks a default-on feature. */
  untickWarning: string | null;
  /** Bundled D1 migrations applied when this feature is enabled. */
  migrations: EdgeDbFeatureMigration[];
}

export interface EdgeDbFeatureContribution {
  /** Contributing plugin id (stamped by the registry / self-declared). */
  pluginId: string;
  features: EdgeDbFeatureDescriptor[];
}

export interface EdgeDbFeatureContext {
  /** Accumulated feature contributions, one entry per contributing plugin. */
  contributions: EdgeDbFeatureContribution[];
}

// ─── Collector ───────────────────────────────────────────────────────────────

// Feature keys are namespaced dotted identifiers: '<pluginId>.<key>'
// (e.g. 'pluradash.pages'). Dots are REQUIRED in the key — a regex without
// '.' would silently drop every namespaced feature (fail-closed collector).
const FEATURE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/;

/**
 * Validate one contribution fail-closed: feature keys MUST be namespaced to
 * the contributing plugin (same ownership discipline as hook targets), the
 * category must be whitelisted and migrations well-formed. Returns the
 * sanitized contribution or null (invalid — skipped with a log line).
 */
function sanitizeContribution(
  pluginId: string,
  features: unknown,
): EdgeDbFeatureContribution | null {
  if (!pluginId || !Array.isArray(features) || features.length === 0) return null;
  const clean: EdgeDbFeatureDescriptor[] = [];
  for (const raw of features) {
    const f = raw as Partial<EdgeDbFeatureDescriptor> | null;
    if (!f || typeof f.key !== 'string') continue;
    if (!f.key.startsWith(`${pluginId}.`)) {
      console.error(`[edgeDbFeatureHooks] Feature key '${f.key}' of plugin '${pluginId}' violates namespace ownership — skipped.`);
      continue;
    }
    if (!(EDGE_DB_FEATURE_CATEGORIES as readonly string[]).includes(String(f.category))) {
      console.error(`[edgeDbFeatureHooks] Feature '${f.key}' has invalid category '${String(f.category)}' — skipped.`);
      continue;
    }
    if (!FEATURE_KEY_RE.test(f.key)) {
      console.error(`[edgeDbFeatureHooks] Feature key '${f.key}' contains unsupported characters — skipped.`);
      continue;
    }
    const migrations = Array.isArray(f.migrations)
      ? f.migrations
          .filter((m) => m && typeof m.sql === 'string' && typeof m.version === 'number' && typeof m.name === 'string')
          .map((m) => ({ version: m.version, name: m.name, sql: m.sql }))
      : [];
    clean.push({
      key: f.key,
      category: f.category as EdgeDbFeatureCategory,
      label: typeof f.label === 'string' ? f.label : f.key,
      description: typeof f.description === 'string' ? f.description : '',
      defaultEnabled: f.defaultEnabled === true,
      locked: f.locked === true,
      untickWarning: typeof f.untickWarning === 'string' ? f.untickWarning : null,
      migrations,
    });
  }
  if (clean.length === 0) return null;
  return { pluginId, features: clean };
}

/**
 * Collect Edge-DB feature contributions from all registered plugins.
 *
 * One dispatch per collection — each registered handler returns a partial
 * contribution (or mutates the context, supporting both styles). The plugin
 * id is stamped from the hook registry (`pluginId` on the hook descriptor);
 * contributions failing namespace ownership are dropped fail-closed.
 */
export async function collectEdgeDbFeatures(): Promise<EdgeDbFeatureContribution[]> {
  const hooks = getRegisteredApiPluginHooks()
    .filter((h) => h.target === EDGE_DB_FEATURES_HOOK)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  const byPlugin = new Map<string, EdgeDbFeatureDescriptor[]>();
  for (const hook of hooks) {
    try {
      const result = (await hook.handler({ contributions: [] })) as
        | EdgeDbFeatureContribution
        | EdgeDbFeatureContribution[]
        | EdgeDbFeatureContext
        | undefined;
      const list = Array.isArray(result)
        ? result
        : result && 'features' in result
          ? [result as EdgeDbFeatureContribution]
          : result && 'contributions' in result
            ? (result as EdgeDbFeatureContext).contributions
            : [];
      for (const contribution of list) {
        const pluginId = contribution?.pluginId ?? hook.pluginId ?? '';
        const sanitized = sanitizeContribution(pluginId, contribution?.features);
        if (!sanitized) continue;
        const existing = byPlugin.get(sanitized.pluginId) ?? [];
        byPlugin.set(sanitized.pluginId, [...existing, ...sanitized.features]);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[edgeDbFeatureHooks] Hook "${hook.key}" failed: ${message}`);
    }
  }
  return [...byPlugin.entries()].map(([pluginId, features]) => ({ pluginId, features }));
}

/**
 * Origin attribution of one applied migration (recorded in the Postgres-side
 * manifest `pluradash.edge_db_migrations`) — a migration may come from a
 * standard feature bundle or from a different source entirely.
 */
export interface EdgeDbMigrationSource {
  source: 'feature';
  pluginId: string;
  featureKey: string;
}

/**
 * Resolve the migration set for an enabled-feature selection: union of all
 * enabled features' bundled migrations, deduped by version, sorted ascending.
 * Unknown feature keys are returned in `unknownKeys` (fail-closed handling is
 * the caller's job — provisioning rejects them). Each applied migration is
 * attributed to its contributing plugin/feature in `sources` (first
 * contributor wins the attribution — dedup keeps the earliest key's source).
 */
export function resolveFeatureMigrations(
  contributions: EdgeDbFeatureContribution[],
  enabledKeys: string[],
): { migrations: EdgeDbFeatureMigration[]; unknownKeys: string[]; sources: Map<number, EdgeDbMigrationSource> } {
  const byKey = new Map<string, { feature: EdgeDbFeatureDescriptor; pluginId: string }>();
  for (const contribution of contributions) {
    for (const feature of contribution.features) {
      byKey.set(feature.key, { feature, pluginId: contribution.pluginId });
    }
  }
  const unknownKeys = enabledKeys.filter((key) => !byKey.has(key));
  const deduped = new Map<number, EdgeDbFeatureMigration>();
  const sources = new Map<number, EdgeDbMigrationSource>();
  for (const key of enabledKeys) {
    const hit = byKey.get(key);
    if (!hit) continue;
    for (const migration of hit.feature.migrations) {
      if (!deduped.has(migration.version)) {
        deduped.set(migration.version, migration);
        sources.set(migration.version, { source: 'feature', pluginId: hit.pluginId, featureKey: hit.feature.key });
      }
    }
  }
  return { migrations: [...deduped.values()].sort((a, b) => a.version - b.version), unknownKeys, sources };
}

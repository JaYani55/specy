# 2026-12-23 — Edge-DB feature selection (create dialog) + extensible `edgeDb.features` hook

## Summary

Managed Edge-DBs become **feature-composable**:

1. **Create dialog with core-feature options (German copy).** "Edge-Datenbank
   erstellen" opens a modal grouped by category:
   - **Inhalt:** *Seiten* (always on — locked; the page schemas ride along and
     cannot be deactivated separately) and *Objekte* (default on, untickable).
   - **Authentifizierung:** *Pluracon SSO* — default on; un-ticking it shows a
     warning dialog ("Ohne Pluracon SSO ist standardmäßig KEINE
     Authentifizierung installiert. Du musst ein eigenes
     Authentifizierungssystem in deiner Anwendung einrichten …") with
     *Behalten* / *Trotzdem deaktivieren*.
2. **Extensible feature registry table.** `pluradash.edge_db_features` (plugin
   migration 038) — one row per contributed feature with the owning
   **plugin_id**, category, German copy, default/locked/untick-warning flags
   and the bundled D1 migrations. The collector materializes hook
   contributions into it (upsert + **per-provider prune**, same discipline as
   `hooks:sync`). `pluradash.edge_databases` gains `enabled_features text[]`
   (NOT NULL, CHECK ≥ 1 key) recording the dialog selection.
3. **Core hook target `edgeDb.features`** (api · transform/collector ·
   **wired**): `collectEdgeDbFeatures()` in `api/lib/edgeDbFeatureHooks.ts`
   fans out to all registered plugins; each contribution is validated
   **fail-closed** — feature keys MUST be namespaced `<pluginId>.*` (same
   ownership discipline as hook targets), categories whitelisted, migrations
   well-formed. `resolveFeatureMigrations()` unions enabled features'
   bundled migrations (deduped by version, applied ascending). Consumers: the
   PluraDash `GET /edge-db/features` route (dialog options) and the
   provisioning/migrate engines (migration selection + `sync_entities`
   derivation).

**Per-feature D1 migration split.** The bundled Edge-DB migrations are
re-numbered for feature granularity (idempotent — existing Edge-DBs converge
via `IF NOT EXISTS`):

| version | file | applied when |
|---|---|---|
| 1 | `0001_specy_baseline.sql` | always (`_specy_migrations`, `_specy_project_config` — infrastructure) |
| 2 | `0002_specy_sso_base.sql` | Pluracon SSO (`app_roles`, `app_users`, `app_user_roles`) |
| 3 | `0003_specy_content_access.sql` | any content feature (`_specy_role_policies`, `_specy_entry_grants`) |
| 4 | `0004_specy_pages.sql` | Seiten (`page_schemas` + `pages`; retires `_specy_entries`) |
| 5 | `0005_specy_objects.sql` | Objekte (`objects`) |

Provisioning validates the selection server-side (locked features
force-included, unknown keys → 400, empty → 400), applies only the selected
union, sets `sync_entities` (`page`/`object`) and `schema_version` to the
highest applied version. `migrateEdgeDb` selects pending migrations
**per the row's enabled features** (legacy rows without the column default to
the full set). The sync consumer skips entity/grant events for entity types
not in an Edge-DB's `sync_entities` (zero event cost for disabled features);
`edge.sync.schema` events only flow while pages are enabled (trigger is
schema-event based; reconcile resolves page-referenced schemas).

## Files Added

- `api/lib/edgeDbFeatureHooks.ts` — hook target (annotated `Core hook target:`
  block, status wired), context/contribution/descriptor types, fail-closed
  collector `collectEdgeDbFeatures()`, `resolveFeatureMigrations()`.
- `plugins/pluradash/api/edgeDbFeatureContribution.ts` — PluraDash's own
  contribution: `pluradash.pages` (locked), `pluradash.objects`,
  `pluradash.pluracon-sso` (default on + untick warning), each mapped to its
  bundled migration versions; German copy.
- `plugins/pluradash/edge-db-migrations/0001_specy_baseline.sql` (renumbered
  from 0001 sso baseline), `0002_specy_sso_base.sql` (renamed),
  `0003_specy_content_access.sql` (renamed), `0004_specy_pages.sql` (renamed
  + pages/schemas only), `0005_specy_objects.sql` (new split from 0003).
- `plugins/pluradash/migrations/038_edge_db_features.sql` (+downmigration) —
  registry table + `enabled_features` column + CHECK.
- `tests/` — existing suites cover the flush secret; the collector validation
  logic is exercised indirectly via the manifest loading (see verification).

## Files Changed

- `api/index.ts` — (via `GET /features`) no core route changes; hook dispatch
  lives in the collector.
- `src/types/plugin.ts` — `PluginHookDescriptor.pluginId?: string` (stamped by
  the registry generator so collectors can attribute contributions).
- `scripts/lib/plugin-workspace.mjs` — API hook registry items are generated
  as `.map((h) => ({ ...h, pluginId: '<plugin-id>' }))`.
- `plugins/pluradash/api/storageHooks.ts` — new `pluradash-edge-db-features`
  contribution registered on `edgeDb.features`.
- `plugins/pluradash/api/edgeDbService.ts` — feature-aware provisioning
  (`resolveSelectedFeatures()`, `syncFeatureRegistry()` per-provider prune),
  feature-aware `migrateEdgeDb`, `EdgeDbRow.enabled_features`.
- `plugins/pluradash/api/edgeDb.ts` — `GET /edge-db/features` (soft-403
  contract like GET /), POST accepts `enabledFeatures` (server-validated);
  `projectEdgeDb` exposes `enabledFeatures`.
- `plugins/pluradash/api/edgeSyncConsumer.ts` — `sync_entities` filter for
  entity/grant events; `_specy_entries` comment updated to native tables.
- `plugins/pluradash/edge-db-migrations/index.ts` — 5-migration manifest.
- `plugins/pluradash/plugin.json` — migration 038 registered.
- `plugins/pluradash/src/pages/EdgeDbPage.tsx` — create modal (category
  groups, locked checkbox, SSO untick warning AlertDialog), create posts the
  selection, SSO hint now names the native `pages`/`objects` tables.
- `specs/agents/plugin-hooks.md` — §2.2 `edgeDb.features` row (wired).

## Follow-up (same day): Postgres-side migration manifest (039)

A migration may originate from a source **other than the standard feature
bundles** — the applied set therefore needs an attributable record beyond the
D1-side `_specy_migrations` journal:

- `plugins/pluradash/migrations/039_edge_db_migrations.sql` (+down) —
  `pluradash.edge_db_migrations` (`edge_db_id` FK cascade, `version`, `name`,
  `checksum`, `source` ('feature' | 'manual' | 'custom'),
  `source_plugin_id`, `source_feature_key`, `applied_at`, unique per
  `(edge_db_id, version)`). Tenant-admin readable per RLS (see below) and
  surfaced as the **Migrationsverlauf** in the Edge-DB page.
- **RLS:** select policy readable by the **tenant admins of the workspace** —
  the Edge-DB's effective owners (they are the client creating the DB):
  `owner_user_id = current_user_id()` OR `is_tenant_admin(edb.tenant_id)` OR
  platform `is_support()`/`is_super_admin()` (standard cross-tenant posture).
  Other workspaces/accounts get zero rows. No write policies (the
  provisioning/migrate engine writes via the service role).
- `api/lib/edgeDbFeatureHooks.ts` — `resolveFeatureMigrations` now also
  returns per-version source attribution (`EdgeDbMigrationSource`).
- `plugins/pluradash/api/edgeDbService.ts` — provisioning and migrate record
  every applied migration into the manifest (best-effort upsert; the D1
  journal stays authoritative) with feature attribution.
- `plugins/pluradash/api/edgeDb.ts` — `GET /edge-db/manifest`: gated by the
  standard Edge-DB gate (`assertEdgeDbAccess` — root workspace admin +
  support/super-admin), matching the RLS audience exactly.
- `plugins/pluradash/src/pages/EdgeDbPage.tsx` — **Migrationsverlauf**
  section in the active-state card: version, name, source badge
  (Funktion/Manuell/Benutzerdefiniert), contributing plugin, applied-at
  (German copy, tenant-admin readable).
- `plugins/pluradash/plugin.json` — migration 039 registered.
- Plan doc: W-16 added.

## Follow-up (same day): registry backfill + graceful missing-migration errors

Deployment review surfaced two degradation bugs when the plugin migrations
038/039 had not been applied: the create dialog silently fell back to
„Funktionsauswahl nicht verfügbar“ (registry upsert errors swallowed), and
the manifest route surfaced a misleading 404. Fixes:

- **Backfill in the hook manifest + hook management tool:** the
  `edgeDb.features` hook is now **declared in `plugin.json` hook_metadata**
  with a structured `edgeDbFeatures` payload (feature keys, German copy,
  defaults, locked/untick-warning, referenced bundled migration names) — the
  build-time projection the tooling reads without executing plugin code.
  `npm run hooks:sync` backfills `pluradash.edge_db_features` from these
  declarations (`scripts/lib/edge-db-feature-backfill.mjs`): migration SQL
  resolved from the plugin's bundled migrations folder, **fail-closed** on
  malformed declarations/missing files, per-provider pruning, idempotent.
  The runtime hook handler remains the live source of truth.
- **Graceful degradation (42P01/PGRST205 detection):** when the registry
  tables are missing, `hooks:sync` **skips the backfill with a warning**
  („apply the plugin migrations (038/039) first, then re-run“) instead of
  failing the whole run; the runtime routes (`GET /features`, create, manifest)
  return a graceful **503 + `missingMigrations` flag** with the German hint
  „bitte führe zuerst die fehlenden Plugin-Migrationen (038/039) aus“.
- **UI tooltip:** the Edge-DB page surfaces the hint as an amber banner and a
  **Tooltip on „Edge-Datenbank erstellen“** („Migrationen zuerst ausführen“);
  the misleading silent fallback text only renders when the degradation is
  NOT migration-related.
- **Backfill-script rules** added to
  [`specs/platform/core-hooks-registry.md`](../platform/core-hooks-registry.md)
  §5 (declarative manifest, hooks:sync integration, graceful degradation,
  matching runtime degradation, no dual-source drift).

Files: `scripts/lib/edge-db-feature-backfill.mjs` (new),
`scripts/sync-core-hooks.mjs`, `plugins/pluradash/plugin.json`,
`plugins/pluradash/api/edgeDbService.ts` (`isMissingRelationError`,
`EDGE_DB_MIGRATIONS_HINT`), `plugins/pluradash/api/edgeDb.ts`,
`plugins/pluradash/src/pages/EdgeDbPage.tsx`,
`specs/platform/core-hooks-registry.md` §5.

Operator remediation for the reported deployment: apply the plugin
migrations (038/039), then run `npm run hooks:sync` — the feature registry
backfills and the create dialog shows the real options.

## Follow-up (same day): three runtime bugs from deployment review

1. **Create dialog showed no feature options** despite a populated registry
   table: the collector's key-shape regex (`/^[a-zA-Z0-9-]+$/`) rejected
   DOTS — every namespaced feature key (`pluradash.pages`) was silently
   dropped fail-closed. Fixed: `FEATURE_KEY_RE` now allows dots (they are
   REQUIRED in the key). This was the „Funktionsauswahl nicht verfügbar“
   root cause.
2. **Manifest route 404ed pre-creation** („Keine Edge-Datenbank vorhanden."):
   the page polls the manifest before any Edge-DB exists. Fixed: the route
   returns `200 { manifest: [] }` when no Edge-DB row exists — the log of a
   not-existing database is simply empty, not an error.
3. **Delete left a `deleted` tombstone row** in `pluradash.edge_databases`:
   teardown (`DELETE /edge-db`), provisioning rollback and the stale-
   provisioning sweep now **hard-delete** the registry row (quota slot frees,
   `edge_db_migrations` cascades via the FK; Postgres content untouched —
   ED-8). The `deleted` status remains in the schema CHECK but is no longer
   written (plan §8 W-17).

## Follow-up (same day): trigger 42703 on page writes + synchronous initial backfill

- **Page writes failed with `42703: record "v_row" has no field "version"`.**
  The outbox entity trigger (`202612220003`) read `v_row.version` inside a
  CASE branch — plpgsql resolves record field references at plan time
  against the record's tuple descriptor, so the branch guard does not
  protect it (pages have no `version` column; objects do). **Fixed via JSON
  extraction** (`to_jsonb(v_row)->>'version'` — runtime resolution on both
  record shapes), with a comment documenting the polymorphic-field rule.
  The migration is checksum-drifted and therefore re-applied idempotently by
  the runner (create-or-replace).
- **No initial backfill of existing content.** Provisioning relied on the
  queued `edge.sync.reconcile` — queue-dependent and failure-invisible. The
  consumer now exports `runDirectReconcile()`; provisioning and
  `migrateEdgeDb` run the reconcile **directly and synchronously** after
  setup — existing published pages/objects/schemas land in the fresh
  Edge-DB within the create request, failures surface as `sync_error` +
  `last_error`. Plan §8 W-18.

## Impact Analysis

- **Database**: plugin-only — `pluradash.edge_db_features` (RLS on, no
  policies, service-role only), `edge_databases.enabled_features` + CHECK.
  No core schema changes. Registry backfill: `npm run hooks:sync` requires the
  operator's Supabase PAT to upsert the new `edgeDb.features` target into
  `public.core_hooks`; the build-time lint (annotation + dispatch-site
  consistency) passes and gates every build.
- **Runtime**: feature selection reduces per-Edge-DB work to the ticked
  features (no object events/sync for unticked features). Provisioning
  applies only selected migrations — smaller, purpose-built Edge-DBs.
- **API surface**: `GET /api/plugin/pluradash/edge-db/features` (gated, soft
  403); POST body gains optional `enabledFeatures` (unknown keys → 400).

## Verification

- `npm test` — 866 pass / 0 fail.
- `npm run typecheck` clean; touched `api/` files clean in `typecheck:api`
  (remaining errors are pre-existing plugin-workspace debt, none touched).
- `npm run build` — prebuild hook-registry lint passes (`edgeDb.features`
  annotation + dispatch-site consistency), vite build succeeds.

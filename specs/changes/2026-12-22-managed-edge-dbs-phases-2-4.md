# 2026-12-22 — Managed Edge-DBs: Phases 2–4 implemented (code)

Implements Phases 2, 3 and 4 of
[`specs/plans/managed-edge-dbs-content-sync.md`](../plans/managed-edge-dbs-content-sync.md)
(Phase 1 shipped earlier today — see the plugin repo docs). Plugin-side work
is additionally documented in the PluraDash repository (`plugins/pluradash/`,
gitignored workspace).

## Revision (same day, product decision): per-account allowance model

The original tenant-row entitlement gate blocked super-admins and was too
rigid for rollout. Revised per product decision:

- **Super-admin owners**: UNLIMITED active Edge-DBs in any tenant (full
  gate + quota bypass) — fixes the reported "nicht freigeschaltet" error on
  super-admin accounts.
- **Owners with the platform `support` role**: entitled for at least 1.
- **Every other workspace admin**: entitled iff the per-account allowance
  (`pluradash.edge_db_allowances.allowance`, default 0, super-admin-editable
  0–100) is ≥ 1.
- Quota enforcement moved DB-side into `pluradash.enforce_edge_db_owner_quota()`
  (BEFORE INSERT trigger; the fixed 1-per-owner unique index could not
  express role-dependent limits and was dropped; the 1-per-tenant index
  remains). `pluradash.tenant_entitlements` (036) is dropped — superseded,
  never populated.
- New super-admin surface: **"Edge-Dienste"** section on /admin/accounts
  (`page: 'accounts'`, super-admin only) — per-account allowance + active
  count, inline edit; routes `GET/PUT /api/plugin/pluradash/admin/edge-db/allowances`.
- Gate/soft-error fix: the plugin GET route previously mapped EVERY gate
  error to "nicht freigeschaltet" — now only 403 denials render the locked
  card; 400/503 surface as real errors.
- EdgeDbPage now sends the active workspace id (`tenantId`) on every call so
  staff personas can target tenants without membership claims.

Files: `migrations/037_edge_db_allowances.sql` (+down),
`api/edgeDbAdmin.ts`, `src/pages/admin/EdgeServicesAdminSection.tsx`, gate
revisions in `api/edgeDbService.ts` / `api/edgeDb.ts`, registration in
`plugin.json` + `src/index.tsx` (incl. the missing Edge-DB sidebar item).

## Summary

1. **Phase 2 (Edge-DB lifecycle, PluraDash):** `pluradash.edge_databases`
   registry (1-per-account/per-tenant quota via partial unique indexes) +
   `pluradash.tenant_entitlements` gate source; fail-closed gate (root
   workspace admin, no sub-tenant scope, entitlement OR platform
   support/super-admin role); bundled D1 SQL migrations (`0001` SSO/RBAC
   baseline, `0002` sync mirror) applied with SHA-256 checksums recorded in
   `_specy_migrations`; provisioning transaction with rollback + stuck-
   provisioning recovery; migrate/teardown/sync routes; German gated UI page.
2. **Phase 3 (core queue events):** core-owned `EDGE_SYNC_QUEUE` producer +
   consumer + minute-cron in `wrangler.default.jsonc` (queue name
   `{worker-name}--core--edge-sync` (BIPS naming convention: `{worker}--{owner}--{purpose}`, core as owner), created + placeholder-filled by the setup
   wizard); generic `enqueueCoreQueueMessage(env, payload)`; the
   `public.edge_sync_outbox` + uniform triggers for pages, objects (incl.
   RPC writes), entry_access_grants, object_role_policies and sub_tenants
   purge; claim/mark RPCs with `FOR UPDATE SKIP LOCKED`; `scheduled()` now
   drains the outbox onto the queue and fans out the previously unwired
   `system.scheduled` hook (status declared → wired).
3. **Phase 4 (sync consumer & reconciler, PluraDash):** `queue.message` hook
   handler applies `edge.sync.entity` (version-guarded upsert, latest-
   committed-state fetch — never the payload), `edge.sync.grant` (atomic
   grant-set replacement), `edge.sync.policy` (read-path mirror refresh),
   `edge.sync.sub_tenant_purge` and `edge.sync.reconcile` (full diff:
   upsert, grants/policies replace, prune orphans) to every active Edge-DB
   of the tenant; `system.scheduled` sweep hook; manual sync + schema
   version + sync status surfaced in the UI.

## Files Added (core)

- `migrations/202612220003_edge_sync_outbox.sql` — outbox table + triggers +
  claim/mark RPCs (registered in `scripts/lib/migration-order.mjs`).
- `api/lib/queueEvents.ts` — `EdgeSyncMessage` envelope (generic),
  `enqueueCoreQueueMessage()`, `drainEdgeSyncOutbox()` (SKIP LOCKED claim).

## Files Changed (core)

- `api/lib/supabase.ts` — `EDGE_SYNC_QUEUE?: Queue` binding on `Env`.
- `api/index.ts` — `scheduled()`: outbox drain + `system.scheduled` fan-out
  (error-isolated per hook).
- `api/lib/queueHooks.ts` — `ScheduledHookContext` type; hook target
  annotation `system.scheduled` Status declared → **wired** (dispatch point
  documented); registry backfilled via `npm run hooks:sync` (needs the
  operator's Supabase PAT) and verified by `hooks:sync -- --lint`.
- `wrangler.default.jsonc` — `rules` (Text loader for `**/*.sql`) +
  `triggers.crons` (`* * * * *`); the `queues` block is **generator-owned**
  (`scripts/lib/plugin-workspace.mjs` always merges the core
  `EDGE_SYNC_QUEUE` producer/consumer — named
  `{worker-name}--core--edge-sync` per the BIPS convention — with plugin
  queue intents into ONE producers/consumers pair, and idempotently ensures
  `rules`/`triggers` in existing deployments' generated configs, which
  never re-read the template).
- `scripts/lib/first-time-setup.mjs` — queue placeholder fill +
  create-or-get step (step 4b).
- `specs/agents/plugin-hooks.md` — §2.3 `system.scheduled` wired row;
  §2.4 declared-but-unwired table updated.

## Files Added/Changed (PluraDash plugin — separate repo, gitignored workspace)

- `migrations/036_edge_databases.sql` (+ down) — registry + entitlements.
- `edge-db-migrations/` — `0001_specy_sso_base.sql`, `0002_specy_sync_mirror.sql`,
  `index.ts` (ordered manifest + checksums), `raw.d.ts`. Imported as raw
  strings via the wrangler **Text rule** (`rules: [{ type: 'Text', globs:
  ['**/*.sql'] }]` — the Worker build's esbuild has no `?raw` convention;
  Vite never builds the API).
- `api/edgeDbService.ts` — D1 REST helpers, gate, provision/migrate/delete,
  stuck-provisioning sweep.
- `api/edgeDb.ts` — gated routes (GET/POST/migrate/sync/DELETE).
- `api/edgeSyncConsumer.ts` — `queue.message` handler + scheduled sweep.
- `api/storageHooks.ts` — `pluradash-edge-sync` (queue.message) +
  `pluradash-edge-db-scheduled-sweep` (system.scheduled) contributions.
- `src/pages/EdgeDbPage.tsx` + `src/index.tsx` registration — gated UI.
- `plugin.json` — migrations 034–036 registered; two hook_metadata entries.

## Impact Analysis

- **Database**: one new core table (`public.edge_sync_outbox`) + trigger
  functions on five existing tables (AFTER triggers, no behavior change for
  existing writes — each write adds one outbox row); plugin tables in the
  `pluradash` schema only. All idempotent; downmigrations present.
- **Runtime**: Worker gains a minute-cron (outbox drain + plugin sweeps) and
  a queue consumer; drain is a no-op when the queue binding is absent.
  Emission is best-effort — a queue outage never blocks user-facing writes
  (the reconcile sweep is the backstop, ED-9).
- **API surface**: new plugin routes under `/api/plugin/pluradash/edge-db`
  (super-gated); no core route changes.

## Operational prerequisites (deployment)

1. `npm run setup` creates the edge-sync queue; **existing deployments**:
   `npx wrangler queues create <worker-name>-edge-sync` (e.g.
   `specy-dev-edge-sync`) before the next deploy.
2. `npm run hooks:sync` with `SUPABASE_ACCESS_TOKEN` to backfill
   `public.core_hooks` (system.scheduled → wired).

## Verification

- `npm run typecheck` clean; `npm run typecheck:api` — the files touched by
  this change are clean (remaining errors are pre-existing plugin-workspace
  debt: `sync/routes.ts`, `knowledgeBase.ts`, `plugin-metadata.ts` logger
  enums, `smsNotificationService.ts` MEDIA_BUCKET narrowing — none touched).
- `npm test` — 854 pass / 0 fail (bundle budget ratcheted +20 KB with
  measurement note: EdgeDbPage + admin card).
- `npm run build` — prebuild hook lint (hook registry dispatch consistency)
  and binding-intent validation pass; vite build succeeds.

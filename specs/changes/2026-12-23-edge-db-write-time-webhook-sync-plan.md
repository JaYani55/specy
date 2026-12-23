# 2026-12-23 — Managed Edge-DBs: Rewrite implemented (write-time webhook sync + native core content tables)

## Summary

Reopened [`specs/plans/managed-edge-dbs-content-sync.md`](../plans/managed-edge-dbs-content-sync.md)
and added **§8 Rewrite Plan** after review of the shipped Phase 3/4 implementation
rejected two of its decisions:

1. **Minute-cron drain violates idle-no-cost.** `claim_edge_sync_outbox()` runs every
   minute (1440×/day) even when the outbox is empty — *no actions must mean no read and
   no write*. Rewrite: the outbox's AFTER INSERT trigger fires a **pg_net webhook** to a
   new core route `POST /api/edge-sync/flush`, which claims pending rows
   (`SKIP LOCKED`, unchanged) and enqueues them onto `EDGE_SYNC_QUEUE` immediately.
   Write-to-D1 latency drops from ≤60 s to ~1–2 s; idle state produces zero DB
   reads/writes. Durability without cron: a failed flush leaves the row unclaimed and
   the **next write flushes all pending rows**; the daily reconcile stays the backstop
   (ED-9). The `* * * * *` cron is removed as drain driver; one **hourly** cron remains
   solely for the `system.scheduled` fan-out (plugin sweeps — stale-provisioning
   recovery, daily reconcile — cannot run from a webhook). pg_net-less operators get a
   documented `edge_sync.webhook_mode = 'cron'` fallback.
2. **No native content tables in D1.** The bundled migrations lack pages, page schemas
   and objects; everything was mirrored into the opaque `_specy_entries (payload_json)`.
   Rewrite: new bundled D1 migration `0003_specy_core_content.sql` creates **native,
   core-named tables** `page_schemas`, `pages`, `objects` (column subset of the
   Postgres core shape + `version`/`visibility`) so an Edge-DB works out of the box.
   `_specy_entries` is dropped (pure cache; post-migrate reconcile repopulates).
   Consumer rewritten to upsert real columns; version guard, ED-5 visibility rules and
   ED-10 server-side projection unchanged.

**Fully implemented same day** (phases R1–R3 of the rewrite plan §8.5): the
minute-cron drain is replaced by write-time webhook dispatch, the Edge-DB gains
the native core content tables (`page_schemas`, `pages`, `objects`), and the
reconcile storm / outbox RLS findings are fixed. The sections below reflect the
shipped state.

## Same-day amendments (review of the shipped implementation)

- **Queue-volume root cause (§8.1 #4):** the PluraDash scheduled sweep enqueued a
  scheduled reconcile for every active Edge-DB on every minute-cron tick — ≈1440
  queue messages/day for a single active Edge-DB. **Fixed in the plugin sweep**
  (`plugins/pluradash/api/edgeSyncConsumer.ts`): reconcile enqueue is now gated on
  `last_reconciled_at` older than 24 h (≤1/day per Edge-DB); write-time events keep
  the mirror fresh between reconciles. The §8 W-6 hourly cron keeps this bound.
- **Outbox RLS (§8 W-14, implemented):** `public.edge_sync_outbox` had **no RLS**.
  `migrations/202612220003_edge_sync_outbox.sql` now enables RLS with read-only
  select policies — super-admins see all rows; workspace admins (Edge-DB owners)
  see their own workspace's rows via `is_tenant_admin((message->>'tenantId')::uuid)`
  (regex-guarded against malformed tenantId). No write policies; the Worker's
  service-role drain is RLS-exempt and unaffected.

## Files Added (implementation)

- `migrations/202612230001_edge_sync_webhook_dispatch.sql` — R1: guarded `pg_net`
  enable, `system_config` seeds (`edge_sync.webhook_url` / `webhook_secret` /
  `webhook_mode`), debounced `edge_sync_outbox_notify()` AFTER INSERT trigger
  (burst-coalescing: fires only when the inserted row is the only pending row),
  and the `edge.sync.schema` outbox trigger on `page_schemas` (tenant-owned
  schemas only — global schemas reach tenant Edge-DBs via reconcile). Registered
  in `scripts/lib/migration-order.mjs` (before the catalogue-repair tail).
- `api/routes/edgeSync.ts` — `POST /api/edge-sync/flush`: bearer secret check
  (`flushSecretMatches`, constant-time) against `system_config`, then the
  unchanged `drainEdgeSyncOutbox()` (SKIP LOCKED claim → queue enqueue →
  mark-sent). No auth middleware — service-to-service webhook. Mounted as
  `/api/edge-sync`.
- `tests/edgeSyncFlush.test.mjs` — 7 cases for the constant-time secret compare
  (exact/prefix/suffix/single-char/garbage/unconfigured).
- `plugins/pluradash/edge-db-migrations/0003_specy_core_content.sql` — R2:
  native core-named tables `page_schemas`, `pages`, `objects` (Postgres column
  subset + `version`/`visibility`, JSON columns as TEXT), `_specy_entries`
  **dropped** (pure cache, post-migrate reconcile repopulates).

## Files Changed (implementation)

- `api/lib/queueEvents.ts` — `edge.sync.schema` envelope type; `flushSecretMatches()`
  constant-time compare helper; doc comments updated (drain is write-time).
- `api/index.ts` — mounted `/api/edge-sync`; `scheduled()` comment updated: the
  hourly drain call is now the **residual safety net** (recovers failed webhook
  flushes within the hour) and the drain for `webhook_mode = 'cron'` installs.
- `wrangler.default.jsonc` — `triggers.crons` `* * * * *` → `0 * * * *` (hourly;
  `system.scheduled` fan-out only).
- `scripts/lib/plugin-workspace.mjs` — the generator **upgrades** existing
  deployments' minute-cron in place (old value + comment replaced) and inserts
  the hourly block only when no `triggers` section exists — no duplicate keys.
- `scripts/lib/first-time-setup.mjs` — new post-deploy step 12
  `configureEdgeSyncWebhook`: prompts for the Worker's public URL (skippable —
  daily reconcile backstop remains), generates a 32-byte hex secret, upserts
  `system_config ('edge_sync', 'webhook_url' | 'webhook_secret')`.
- `plugins/pluradash/edge-db-migrations/index.ts` — 0003 registered (checksums
  computed at load time, `_specy_migrations`-recorded).
- `plugins/pluradash/api/edgeSyncConsumer.ts` — consumer rewritten onto the
  native tables: `edge.sync.entity` upserts/deletes real `pages`/`objects`
  rows (column projections, version guard `WHERE excluded.version >=
  <table>.version`); **new `edge.sync.schema` handler** (`page_schemas` upsert/
  delete); `edge.sync.sub_tenant_purge` deletes from `pages`+`objects`;
  reconcile upserts pages/objects + tenant-owned & global `page_schemas`, then
  prunes via a UNION-ALL mirror listing. Grants/policies unchanged.
- `plugins/pluradash/api/edgeDbService.ts` — `migrateEdgeDb` enqueues an
  `edge.sync.reconcile` (reason 'initial') after applying pending migrations
  (W-12 upgrade path).
- `specs/agents/plugin-hooks.md` — §2.3 `system.scheduled` dispatch point →
  hourly cadence; wired-note updated.
- `specs/platform/webhooks.md` — new §6 cross-reference distinguishing the
  internal edge-sync flush webhook from tenant-scoped outbound subscriptions.

## Files Added (planning)

- This record's §8 plan addition (see git history of this file for the
  plan-only version of this entry).

## Files Changed (planning)

- `specs/plans/managed-edge-dbs-content-sync.md` — status header reopened (§8 approved,
  not yet implemented); **§8 Rewrite Plan added** (motivation §8.1, webhook design
  W-1…W-8, native tables W-9…W-13, invariant delta ED-9′/ED-14/ED-15, phases §8.5,
  test plan §8.6). Supersedes the §3.4 minute-cron drain (C-9/C-11) and the
  `0002_specy_sync_mirror.sql` generic mirror where they conflict.
  Same-day amendments: §8.1 #4 (reconcile storm root cause), §8.1 #5 (outbox RLS),
  W-6 (daily reconcile gate), W-14 (RLS).
- `migrations/202612220003_edge_sync_outbox.sql` — RLS section added (1b): enable RLS +
  two read-only select policies (super-admin / tenant admin), regex-guarded tenantId
  cast. Idempotent (`drop policy if exists` + `create policy`); no changes to table,
  triggers or claim/mark RPCs.
- `plugins/pluradash/api/edgeSyncConsumer.ts` — scheduled sweep reconcile now gated on
  `last_reconciled_at` (> 24 h); sweep selects `last_reconciled_at` alongside
  `tenant_id, status`. Plugin-repo documentation of this fix lives in the PluraDash
  repository (gitignored workspace).

## Impact Analysis

- **Database**: RLS shipped with `202612220003_edge_sync_outbox.sql` (two read-only
  policies; drain unaffected — service role is RLS-exempt; no grants revoked for the
  Worker). Planned R1 migration `202612230001_edge_sync_webhook_dispatch.sql`
  (pg_net extension, notify trigger on `edge_sync_outbox`, `system_config` keys) with
  downmigration; all existing outbox triggers/RPCs unchanged.
- **Runtime**: the daily reconcile gate cuts observed queue volume for one active
  Edge-DB from ≈1440 to ≤1 message/day + per-write entity events. Planned:
  `* * * * *` → `0 * * * *` (drain moves to the flush route; `system.scheduled`
  fan-out becomes hourly), new unauthenticated-data route gated by a low-sensitivity
  dispatch secret (can only trigger an idempotent drain).
- **API surface**: none yet. Planned: `POST /api/edge-sync/flush` (core, secret-gated).
  No hook targets added or removed; `system.scheduled` dispatch point documented as
  hourly in R3.

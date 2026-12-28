# Managed Edge-DBs (Cloudflare D1) & Content Sync Layer

> **Status:** Phases 1–4 implemented (2026-12-22, see [`changes/2026-12-22-managed-edge-dbs-phases-2-4.md`](../changes/2026-12-22-managed-edge-dbs-phases-2-4.md)); **§8 rewrite plan approved, not yet implemented** — the rewrite supersedes the minute-cron drain (§3.4, C-9/C-11) and the generic `_specy_entries` mirror (§3.3, 0002) where they conflict.
> **Date:** 2026-12-22 (§8 added 2026-12-23)
> **Scope:** Cross-boundary feature — **Specy Core** (generic queue-event emission, outbox, hook wiring) + **PluraDash plugin** (admin D1 connection, Edge-DB lifecycle, bundled D1 migrations, sync consumer & UI)
> **Builds on:** Chunks 1.5–1.7 (SSO-only sub-tenants, `entry_access_grants`, `delete_sub_tenant()`), Core Hooks Registry (2026-12-20), [`hook-registry-runtime-tiers.md`](hook-registry-runtime-tiers.md) (entitlement gate K10), [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md) (Chunk 2 — customer D1 JWT contract)
> **Amends:** Decision **D1** of the Chunk-2 plan ("customers self-provision D1, managed provisioning deferred until a managed-app product justifies it"). This plan **is** that managed-app product. Note the resolved path is *neither* of the two original options: provisioning happens **plugin-side via the Cloudflare REST API with a stored platform API token** — no core-owned `d1_databases` intent kind is introduced and none is needed; the `d1_databases` intent kind remains deferred.

---

## 0. Code-Verified Corrections (supersede the draft where they differ)

All statements below were verified against the actual codebase on 2026-12-22.

| # | Draft assumption | Verified reality | Consequence |
|---|---|---|---|
| C-1 | Core "wires the existing `admin.connections.sections` UI hook" | The hook target is **declared but unwired** (`specs/agents/plugin-hooks.md` §2: collector `collectAdminConnectionSections()` exists in `api/lib/adminConnectionHooks.ts`, **no call site**, ⚠️ status). Admin connection sections render **manifest-driven** today: `PluginDefinition.adminSections` (`page: 'connections'`) → `src/plugins/loader.ts` → `VerwaltungConnections.tsx` | Phase 1 uses the **existing manifest mechanism** — zero core change, zero EUPL friction. Wiring the collector stays out of scope; if it is ever wired it must follow the Core Hooks Registry discipline (annotation, `hooks:sync`, docs) |
| C-2 | "Route publish/delete through `api/` **or** add an outbox" (open item 2) | The split is fixed, not open: **`objects` mutations already go through `/api/objects` Hono routes** (`src/services/objectService.ts` calls `fetch(${API_URL}/api/objects...)`). **`pages` mutations are direct PostgREST writes from the SPA** (`src/services/pageService.ts` — `.from('pages').insert(...)` / `.update(...)`) | The **`edge_sync_outbox` trigger + drain is REQUIRED, not optional** — for `pages`, for `delete_sub_tenant()` (a Postgres RPC, `202612140001_sub_workspace_lifecycle.sql`), and for any other SPA→PostgREST mutation path. `objects` and `entry_access_grants` (written via `api/routes/entryGrants.ts`) can enqueue directly in-route |
| C-3 | Implied existing queue plumbing | **Core has no queue producer at all**: no `queues` entry in `wrangler.default.jsonc`, no `.send()` anywhere in `api/`. Only the **consumer side** exists (`api/index.ts` `queue()` handler → `queue.message` hook fan-out, currently zero registered producers) | Phase 3 adds the first core-owned queue (producer + consumer declaration in `wrangler.default.jsonc` + an enqueue helper). Queues are core-owned infrastructure like `r2_buckets` — **plugins cannot declare queue bindings** via `wrangler_intents` |
| C-4 | Vague "paid entitlement / support claim" gate (open item 1) | The entitlement mechanism **already exists** and is plugin-resolved: plugin claims (`specs/auth/plugin-claims.md`) — PluraDash's resolver `pluradash.claims_entitlements(p_uid, p_tenant)` reads its own `pluradash.tenant_entitlements` and populates the `entitlements` JWT claim namespace; core-side `hasEntitlement(caller, requiredEntitlement)` (`api/lib/runtimeActionGuards.ts`, K10) checks it **fail-closed**. `support` is a platform `user_roles` role (`is_support()`) — a separate check, never a substitute for billing logic in core | The gate composes **existing primitives**: session posture (audience + `is_tenant_admin` + `sub_tenant_id IS NULL`) AND (PluraDash entitlement claim **OR** `is_support()`). Core never hardcodes PluraDash billing semantics. **Revised 2026-12-22 (product decision):** per-account **allowance** model — super-admins unlimited (full bypass), `support`-role workspace admins entitled for 1 (minimum), everyone else per the super-admin-editable `pluradash.edge_db_allowances.allowance` (managed in /admin/accounts → "Edge-Dienste"); quota enforced DB-side by `pluradash.enforce_edge_db_owner_quota()` (037) — see §3.2 |
| C-5 | Vague field-level projection (open item 3) | `object_role_policies` (`read_paths`/`write_paths`) exists (`202612010004` §4) with the DB-side projection helpers `caller_object_role_policy()` / `project_object_data()` (`202612010005_patch_object_rpc.sql`) | Resolution in §3.4 — mirror full sanitized payload + a **read-only policy projection**; the client app applies read-path filtering with its own RBAC. No write-side projection exists in D1 |
| C-6 | "1 per account" quota anchor | `tenants.owner_user_id` shipped 2026-12-22 (`202612220001_tenant_owner_transfer.sql`) — the audited ownership pointer exists to anchor the per-account quota | Quota indexes in §3.2 are implementable as specified |
| C-7 | "`system.scheduled` / manual reconcile route" | `system.scheduled` is **declared but unwired** — core `scheduled()` only runs core form reminders (`specs/agents/plugin-hooks.md` §3) | The scheduled reconcile sweep requires **core wiring of `system.scheduled`** as a Phase 3 deliverable (precedent + fan-out contract already documented in the hook registry) |
| C-8 | Implied a core API route exists for role-policy management | `object_role_policies` has **no core CRUD route** — it is managed via **direct PostgREST** by tenant admins (RLS insert/update/delete policies, `202612010004` §4) | Policy changes cannot be captured in-route; they need an **outbox trigger on `object_role_policies`** emitting `edge.sync.policy` (see §3.4) |
| C-9 | Implied the drain invocation was an implementation detail | A 1-minute drain pattern already exists as the house standard: `mail_delivery_jobs` (`202609070001`) and `webhook_delivery_jobs` (`202611250001`) are drained by **pg_cron + pg_net** calling internal API routes, with a work-presence gate | The `edge_sync_outbox` drain keeps the **1-minute cadence** but runs on the **Worker's own cron trigger** (`wrangler.jsonc triggers.crons`) — pg_cron+pg_net stays the pattern for Supabase **edge functions** (which cannot run cron); the Worker can, and needs no URL/secret config (see §3.4, C-11) |
| C-10 | Draft stored the D1 API token runtime-entered via UI in an AES-GCM-encrypted Postgres table (`pluradash.cloudflare_d1_config`) | The platform D1 token is a **build-time BYOK secret**, not a runtime-entered credential — users never paste it; the operator provisions it alongside the deployment. The house pattern for this is a **`secrets_store_secrets` intent** (binding `SS_PLURADASH_D1_API_TOKEN`, values never in manifests — `scripts/provision-bindings.mjs` warns and links), consumed via `binding.get()` like `SS_SUPABASE_SECRET_KEY`. Secret replacement propagates to all bound services per Cloudflare docs | §3.1 rewritten: no Supabase table, no AES-GCM helper, no `ENCRYPTION_SECRET`, no UI token entry — the admin card is **status + live verification only**; storage and rotation are deployment concerns (§3.1) |

---

## 1. Core ↔ Plugin Responsibility Split (EUPL §4)

| Layer | Owner | Responsibilities |
| --- | --- | --- |
| **Admin Connections UI** | **PluraDash** | Renders its D1 connection card via the existing manifest-driven `adminSections` (`page: 'connections'`) mechanism (C-1). No core change. |
| **Entity Change Emission** | **Specy Core** | Emits generic queue messages (`edge.sync.entity`, `edge.sync.grant`, `edge.sync.policy`, `edge.sync.sub_tenant_purge`, `edge.sync.reconcile`) via a core-owned Cloudflare Queue (C-3): in-route for `objects`/`entry_access_grants`, via `public.edge_sync_outbox` + drain for `pages`/`delete_sub_tenant()`/`object_role_policies` (C-2/C-8). |
| **Cloudflare D1 Connection** | **PluraDash** | Super-admin status card in Admin Connections for the **build-time** Secrets Store token (`SS_PLURADASH_D1_API_TOKEN` binding) — configured-check + live two-step verification & health status. No runtime token entry. |
| **Edge-DB Management & Migrations** | **PluraDash** | Gated "Edge-DBs" UI, 1-per-account/per-tenant quota, dynamic D1 create/migrate/delete via the Cloudflare REST API, bundled SQL migrations in the plugin repo. |
| **Queue Sync Consumer & Reconciler** | **PluraDash** | Subscribes to Core's `queue.message` hook (and wired `system.scheduled` — C-7), fetches latest sanitized Postgres rows, pushes version-guarded SQL batches to D1. |

**EUPL boundary (strict):**

- Core contains **zero** Cloudflare D1 SDK/API calls, **zero** references to `pluradash.*` tables, and **zero** knowledge of what `edge.sync.*` messages mean beyond their generic envelope — the message types are opaque payloads to Core's enqueue helper.
- No new hook targets are introduced: the plan reuses the registered targets **`queue.message`** (observer, ✅ wired) and **`system.scheduled`** (observer, ⚠️ declared — wiring is a core deliverable, not a new target). Per the hooks contract, no plugin-side registration changes are needed for `queue.message` beyond PluraDash's existing registration.
- Plugin Postgres migrations (`pluradash.edge_databases`, connection config) live in the plugin repo with downmigrations; **bundled D1 SQL** (`edge-db-migrations/*.sql`) is *not* a Postgres migration and never touches `migrations/`.
- Every PluraDash route mounts under the generated `/api/plugin/pluradash/…` prefix.
- Plugin install/uninstall must record/remove `deployment_state` rows (`code`, `migrations`, `claims`, `bindings`) per the deployment-state contract.

---

## 2. Target Architecture

```
Specy Console (Admin)                     Specy Core API / Postgres
  │  Publish page / object / grant          │
  └────────────────────────────────────────►│ 1. Commit to Postgres (RLS)
                                            │ 2. Enqueue lightweight event
                                            │    (objects/grants: in-route;
                                            │     pages/RPC: edge_sync_outbox
                                            │     trigger drained by the API)
                                            ▼
                                  ┌───────────────────┐
                                  │ Cloudflare Queue  │ (core-owned binding)
                                  └─────────┬─────────┘
                                            │ dispatches Core `queue.message` hook
                                            ▼
                              ┌─────────────────────────────┐
                              │ PluraDash Sync Consumer     │
                              │ 1. Lookup active Edge-DB    │
                              │    for tenant_id (else noop)│
                              │ 2. Fetch latest committed   │
                              │    row(s) from Postgres     │
                              │ 3. Strip drafts/staff meta  │
                              │ 4. Read platform D1 token   │
                              │    (SS binding)             │
                              │ 5. Push version-guarded SQL │
                              └─────────────┬───────────────┘
                                            │ Cloudflare D1 REST API
                                            ▼
                              ┌─────────────────────────────┐
                              │ Client Project Edge-DB (D1) │
                              │ • _specy_migrations         │
                              │ • _specy_project_config     │
                              │ • app_users / app_roles     │◄── Client App Worker
                              │ • _specy_entries (mirror)   │    (verifies Specy SSO JWT
                              │ • _specy_role_policies      │     via JWKS + pins tenant_id)
                              │ • _specy_entry_grants       │
                              └─────────────────────────────┘
```

---

## 3. Component Breakdown

### 3.1 Phase 1 — Platform D1 Token Management (PluraDash)

**Architecture (build-time secret, per C-10):** the D1 API token is a **deployment-time BYOK secret**, not a runtime-entered credential. Users never paste it anywhere; the operator provisions it alongside the deployment. No Postgres storage, no AES-GCM helper, no `ENCRYPTION_SECRET`.

**Cloudflare token scope (minimum privilege):** `Account → D1: Edit` only (docs-verified: the D1 REST API requires `D1:Edit`; `user/tokens/verify` proves liveness only and never lists effective permissions, so a real scope proof always requires the D1 dry-run). Explicitly omitted: `Queues: Edit` — Core's queue uses a native Worker binding, never an API token.

**Storage — Cloudflare Secrets Store intent:**

```jsonc
// plugins/pluradash/plugin.json → wrangler_intents.secrets_store_secrets
{
  "binding": "SS_PLURADASH_D1_API_TOKEN",
  "purpose": "cloudflare-d1-api-token",
  "scope": "shared",
  "secret_name": "PLURADASH_D1_API_TOKEN"
}
```

- Provisioning: `npm run bindings:provision` creates/links the binding (values are **never in manifests** — the operator adds the value via `npx wrangler secrets-store secret create <STORE_ID> --name PLURADASH_D1_API_TOKEN --scopes workers --remote`, exactly as the provisioner's missing-secret warning instructs).
- Runtime read: `env.SS_PLURADASH_D1_API_TOKEN.get()` (same consumption pattern as `SS_SUPABASE_SECRET_KEY`); absence → feature reports `unconfigured`, never a hard crash.
- Rotation: editing the secret in Secrets Store replaces it in all bound services (per Cloudflare docs) — no redeploy, no code path needed.
- Target account: the **worker's own** `CF_ACCOUNT_ID` (already a required var for the core `/api/secrets` proxy) — Edge-DBs are provisioned in the platform account; no separate account_id input.

**API routes (super-admin only, `requireAnyJwtRole(['super-admin'])`):**

- `GET /api/plugin/pluradash/admin/connections/d1` → live status: `{ configured, status: 'unconfigured' \| 'active' \| 'auth_error', accountId, lastError }` — runs the two-step verification on read; **never** returns the token or any part of it.
- `POST /api/plugin/pluradash/admin/connections/d1/test` — same verification, explicit operator action.

Both routes derive status statelessly from the binding + live verification — no status table.

**UI:** super-admin card in Admin Connections (manifest-driven section, C-1) with status badge (*Verbunden* / *Nicht konfiguriert* / *Authentifizierungsfehler*), `Account-ID`, *Verbindung testen* — **no token input field** (build-time secret; setup hints point to the Secrets Store command in error copy only, mirroring the `/api/secrets` 503 style).

### 3.2 Phase 2 — Gated "Edge-DBs" Feature (PluraDash)

**Access & eligibility (server-enforced on every route — UI hiding is convenience only):**

1. **Session posture:** authenticated, `specy-console` audience, root workspace admin (`is_tenant_admin = true`, `sub_tenant_id IS NULL`). Sub-tenant SSO identities are strictly denied (CI-27/CI-31).
2. **Feature gate (revised 2026-12-22 — per-account allowance model):**
   - **Super-admin**: full bypass — entitled for **unlimited** Edge-DBs in any tenant, no allowance row.
   - **Workspace admin with the platform `support` role**: entitled for **1** (the DB trigger enforces `GREATEST(allowance, 1)`).
   - **Any other workspace admin**: entitled iff the super-admin-set per-account allowance (`pluradash.edge_db_allowances.allowance`) is ≥ 1 — fail-closed, managed in /admin/accounts → **"Edge-Dienste"** (page: 'accounts', super-admin only).
   - Enforcement is DB-side: `pluradash.enforce_edge_db_owner_quota()` BEFORE INSERT trigger (037) counts active Edge-DBs per owner and rejects over-limit inserts; the workspace-level 1-per-tenant unique index is unchanged. (Supersedes the `tenant_entitlements` row check — that table is dropped in 037.)
3. **Platform readiness:** `503` (*"Edge-DB-Dienst ist derzeit nicht konfiguriert"*) if the Phase 1 connection is not `active`.
4. **Quota:** at most **1 active Edge-DB per `owner_user_id`** (billing/creating account — C-6) **and** at most **1 per `tenant_id`** (prevents conflicting sync targets). Enforced by partial unique indexes, never application code only.

**Schema (`pluradash.edge_databases`, plugin migration + downmigration):**

```sql
CREATE TABLE IF NOT EXISTS pluradash.edge_databases (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  name               text NOT NULL,
  cf_account_id      text NOT NULL,
  -- Nullable: the row is inserted ('provisioning') BEFORE the Cloudflare
  -- database exists, and a failed creation is tombstoned without an id.
  cf_database_id     text NULL UNIQUE,
  status             text NOT NULL DEFAULT 'provisioning'
                       CHECK (status IN ('provisioning','active','sync_error','auth_error','deleting','deleted')),
  -- Nullable with SET NULL: tombstones (status = 'deleted') must never block
  -- auth.users deletion (GDPR/account-removal); active rows always carry the
  -- owner (checked below), and the partial unique index still enforces the
  -- 1-per-account quota for every non-deleted row.
  owner_user_id      uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  schema_version     int NOT NULL DEFAULT 0,
  sync_entities      text[] NOT NULL DEFAULT ARRAY['page','object'],
  -- 'provisioning' rows whose Cloudflare creation never completed are
  -- tombstoned by the scheduled sweep (see §3.3) so the quota slot frees.
  provision_started_at timestamptz NOT NULL DEFAULT now(),
  last_synced_at     timestamptz NULL,
  last_reconciled_at timestamptz NULL,
  last_error         text NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT edge_databases_cf_id_required
    CHECK (status IN ('provisioning', 'deleted') OR cf_database_id IS NOT NULL),
  CONSTRAINT edge_databases_owner_required
    CHECK (status = 'deleted' OR owner_user_id IS NOT NULL)
);

-- 1 active Edge-DB per account AND at most 1 active per workspace
CREATE UNIQUE INDEX IF NOT EXISTS ux_edge_databases_active_owner
  ON pluradash.edge_databases (owner_user_id) WHERE status <> 'deleted';
CREATE UNIQUE INDEX IF NOT EXISTS ux_edge_databases_active_tenant
  ON pluradash.edge_databases (tenant_id) WHERE status <> 'deleted';
```

RLS enabled, no direct write policies; reads/writes flow through PluraDash API routes via the admin client with explicit `(tenant_id, user_id)` authority checks.

**Per-account allowance (037, supersedes `tenant_entitlements`):**

```sql
CREATE TABLE IF NOT EXISTS pluradash.edge_db_allowances (
  user_id     UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  allowance   INTEGER NOT NULL DEFAULT 0 CHECK (allowance >= 0),
  updated_by  UUID REFERENCES public.user_profile(user_id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Managed by super-admins under /admin/accounts → "Edge-Dienste" (`GET/PUT
/api/plugin/pluradash/admin/edge-db/allowances`, super-admin only).

**Workspace-deletion guard (orphan prevention):** a **plugin-owned `BEFORE DELETE` trigger on `public.tenants`** (precedent: PluraDash migration `033` already attaches triggers to core tables — `public.user_profile`, `public.user_roles`) raises an exception while an **active** Edge-DB exists for the workspace, forcing explicit teardown before deletion. Core has no tenant-deletion path today, but the trigger is fail-safe at the SQL layer regardless of how a delete arrives. Rationale for **block over outbox-purge**: blocking cannot orphan a live D1 database holding mirrored customer data, needs no `cf_database_id` stash, and tombstone-only workspaces still cascade cleanly (no live CF resource exists). Core never references `pluradash.*` — the trigger function lives in the `pluradash` schema.

**Owner transfer semantics (one-line decision):** when `tenants.owner_user_id` changes (core transfer RPC, `202612220001`), a plugin-side trigger re-stamps the workspace's active Edge-DB row to the **new** owner — but **rejects the transfer** if the new owner already owns another active Edge-DB (quota invariant ED-4 is preserved at all times, not retro-fitted). The trigger raises the rejection with **standard `ERRCODE '23505'`** (unique_violation semantics, descriptive message) so any invocation surface maps it to `HTTP 409` without a core change — PostgREST maps `23505` natively, and future core routes should follow the same generic mapping. Two plugin-side dependencies: (1) the **downmigration must drop the trigger + function from `public.tenants`** (uninstall discipline); (2) the transfer invocation surface must surface the constraint message verbatim for the 409 body.

### 3.3 Phase 2b — Dynamic Provisioning & Bundled D1 Migrations (PluraDash)

**Bundled migration folder (plugin repo; these are D1/SQLite scripts, not Postgres migrations):**

```text
plugins/pluradash/edge-db-migrations/
├── index.ts                      # Ordered manifest: raw SQL imports + SHA-256 checksums
├── 0001_specy_sso_base.sql       # _specy_migrations, _specy_project_config, app_users, app_roles
└── 0002_specy_sync_mirror.sql    # _specy_entries, _specy_role_policies, _specy_entry_grants + indexes
```

Bundled at build time (`?raw` imports) — no network/R2 dependency during provisioning, versioned in Git, unit-testable against local SQLite.

**`0001_specy_sso_base.sql`:**

- `_specy_migrations (version INTEGER PRIMARY KEY, name TEXT, checksum TEXT, applied_at TEXT)`.
- `_specy_project_config (key TEXT PRIMARY KEY, value TEXT)` — seeded at provision time with `expected_tenant_id`, `jwks_url`, `specy_api_origin`, so the client app's Worker pins `tenant_id` (prevents personal-workspace JWT replay).
- `app_users (user_id TEXT PRIMARY KEY, sub_tenant_id TEXT, email TEXT, tenant_roles_json TEXT NOT NULL DEFAULT '[]', last_seen_at TEXT NOT NULL, created_at TEXT NOT NULL)` — JIT-populated on the first valid Specy SSO JWT (`sub` as PK, never `user_metadata.username`).
- `app_roles (role_key TEXT PRIMARY KEY, label TEXT NOT NULL)` + `app_user_roles (user_id TEXT NOT NULL, role_key TEXT NOT NULL, PRIMARY KEY (user_id, role_key))` — client-owned granular RBAC.

**`0002_specy_sync_mirror.sql`:**

- `_specy_entries (entity_type TEXT, entity_id TEXT, slug TEXT, sub_tenant_id TEXT, visibility TEXT, payload_json TEXT, version INTEGER, synced_at TEXT, PRIMARY KEY (entity_type, entity_id))` + indexes on `(entity_type, slug)` and `(entity_type, sub_tenant_id)`.
- `_specy_role_policies (scope_key TEXT NOT NULL DEFAULT '', role_name TEXT NOT NULL, read_paths_json TEXT NOT NULL, PRIMARY KEY (scope_key, role_name))` — **read-path projection source** for the client app (field-level RBAC mirror; see §3.4). Granularity matches `public.object_role_policies` exactly: its scope is `(tenant_id, coalesce(sub_tenant_id, zero-uuid-sentinel), role_name)` — workspace-scope level, **no per-object column exists** to mirror. `scope_key = ''` is the non-null sentinel for workspace-root scope, because **SQLite treats NULLs as distinct** in `UNIQUE`/`ON CONFLICT` — NULL composite keys would silently duplicate rows.
- `_specy_entry_grants (entity_type TEXT, entity_id TEXT, grantee_kind TEXT, grantee_id TEXT, PRIMARY KEY (entity_type, entity_id, grantee_kind, grantee_id))` + index on `(grantee_kind, grantee_id, entity_type)`.

**Provisioning transaction (`POST /api/plugin/pluradash/edge-db`):**

1. Verify eligibility gates (§3.2) + D1 connection `active`.
2. Insert `pluradash.edge_databases` row with `status = 'provisioning'` (partial unique indexes atomically prevent double creation).
3. Call Cloudflare `POST /accounts/{account_id}/d1/database` with deterministic name `specy-${tenantSlug}-${shortId}`.
4. Apply pending migrations sequentially via `POST /accounts/{account_id}/d1/database/{cf_database_id}/query`, recording each version in `_specy_migrations` (checksum-verified).
5. Seed `_specy_project_config` (`expected_tenant_id`, `jwks_url`, `specy_api_origin`).
6. Update row to `status = 'active'`, `schema_version = latest`.
7. Enqueue initial `edge.sync.reconcile` so existing published `pages`/`objects`/`entry_access_grants` mirror immediately.

**Rollback on failure:** if steps 4–5 fail after step 3 created the Cloudflare DB, best-effort delete the D1 database and mark the row `deleted` (error logged) so the user is not permanently locked out of their 1-per-account slot.

**Stuck-provisioning recovery (Worker crash / timeout between steps 2 and 6):** the partial unique index would otherwise lock the owner's (and the workspace's) quota slot forever. Two recovery paths:
1. **Opportunistic (retry path):** every `POST /api/plugin/pluradash/edge-db` create attempt first sweeps the caller's own stale rows — `status = 'provisioning' AND provision_started_at < now() - interval '5 minutes'` → if `cf_database_id IS NULL`, tombstone directly (nothing to clean in Cloudflare); if `cf_database_id IS NOT NULL`, best-effort Cloudflare lookup + `DELETE` then tombstone. The create then proceeds normally.
2. **Scheduled sweep:** the wired `system.scheduled` reconcile sweep applies the same rule tenant-wide, so a user who never retries still gets their slot back.

**Upgrade & teardown:**

- `POST /api/plugin/pluradash/edge-db/migrate` — applies only newer numbered SQL files; checksum mismatch on an applied version → `sync_error` + operator-visible error.
- `DELETE /api/plugin/pluradash/edge-db` — Cloudflare `DELETE /accounts/{account_id}/d1/database/{cf_database_id}`, row → `deleted` (frees quota; **never touches Postgres content**).

**UI (`EdgeDbPage.tsx`, German copy per K22):** empty state (*"Edge-Datenbank erstellen"* + plain-language explanation, disabled with hint when unentitled or platform token unconfigured); active state with status badge, copyable Database-ID, schema version (*"Migration ausführen"* badge when behind), sync status (*Zuletzt synchronisiert*, error hint), *"Jetzt synchronisieren"*, SSO setup hint (`expected_tenant_id` + JWKS URL), and *"Edge-Datenbank löschen"* with confirm dialog.

### 3.4 Phase 3 — Core Queue Events (Specy Core)

**Envelope (generic — Core does not interpret it):**

```ts
export type EdgeSyncMessage =
  | { type: 'edge.sync.entity'; tenantId: string; entityType: 'page' | 'object'; entityId: string; version: number }
  | { type: 'edge.sync.grant'; tenantId: string; entityType: 'page' | 'object'; entityId: string; version: number }
  | { type: 'edge.sync.policy'; tenantId: string; scopeKey: string; roleName: string }
  | { type: 'edge.sync.sub_tenant_purge'; tenantId: string; subTenantId: string; contentMode: 'reassign' | 'delete' }
  | { type: 'edge.sync.reconcile'; tenantId: string; reason: 'initial' | 'manual' | 'scheduled' };
```

**Trigger points (per C-2):**

| Mutation | Path | Mechanism |
| --- | --- | --- |
| `objects` create/patch/delete | `/api/objects` Hono routes | Direct in-route enqueue |
| `entry_access_grants` insert/delete | `api/routes/entryGrants.ts` | Direct in-route enqueue |
| `pages` publish/update/unpublish/delete | **SPA → PostgREST directly** | `public.edge_sync_outbox` trigger + drain |
| `delete_sub_tenant()` | Postgres RPC | `edge_sync_outbox` (inside the RPC) + drain |
| `object_role_policies` insert/update/delete | **SPA → PostgREST directly** (C-8: no core CRUD route) | `edge_sync_outbox` trigger emitting `edge.sync.policy` + drain — otherwise a tightened `read_paths` would keep serving the stale mirror until the next reconcile |

**Drain invocation (implemented C-11):** the Worker drains its own outbox — `wrangler.jsonc` gains a `* * * * *` cron trigger and core `scheduled()` (1) claims pending `edge_sync_outbox` rows with `FOR UPDATE SKIP LOCKED` via `claim_edge_sync_outbox()`, (2) enqueues them onto the core queue via `env.EDGE_SYNC_QUEUE.send()`, (3) marks them sent, and (4) fans out the wired `system.scheduled` hook for plugin sweeps. The 1-minute latency matches the pg_cron/pg_net house cadence without needing a callable Worker URL or a stored secret — the Worker reads Postgres directly with its service credentials. (pg_cron + pg_net remains the house pattern for Supabase **edge functions**, which cannot run cron.)

**Plugin enqueue surface (C-3 companion):** Core exports a generic `enqueueCoreQueueMessage(env, payload)` helper from `api/lib/` in Phase 3. Plugin routes mount with `Bindings: Env` (`api/plugin-routes.ts`), so PluraDash's provisioning completion and manual-sync button call the helper to enqueue `edge.sync.reconcile` — plugins never bind or reference the queue name directly, and Core stays free to rename/rebind the queue.

**Core deliverables:** queue binding + consumer in `wrangler.default.jsonc` (first queue in the repo, C-3), the `enqueueCoreQueueMessage(env, payload)` helper, `public.edge_sync_outbox` table + triggers (`pages`, `delete_sub_tenant()`, `object_role_policies` — C-2/C-8) + pg_cron/pg_net drain, in-route enqueue for `objects`/`entry_access_grants`, and **wiring of the declared `system.scheduled` target** (C-7) with registry annotation + `hooks:sync`. Implementation-time details go to `/specs/changes/`.

### 3.5 Phase 4 — PluraDash Sync Consumer & Reconciler

Registered on Core's `queue.message` hook:

1. **Fast exit:** no `pluradash.edge_databases` row for `tenantId` with `status IN ('active','sync_error')` → ACK immediately (zero overhead for non-Edge-DB tenants).
2. **Fetch latest committed state from Postgres** (never trust stale queue payloads):
   - **Pages:** if `status = 'published'`, build sanitized JSON (`id`, `slug`, `title`, `content`, `meta`, `updated_at`) with `visibility = 'public'` (or `'granted'` if non-public); if draft/deleted → `DELETE FROM _specy_entries` + `DELETE FROM _specy_entry_grants` for that entity.
   - **Objects:** fetch the object row (`id`, `slug`, `sub_tenant_id`, sanitized non-internal `data`, `updated_at`) plus matching `entry_access_grants`. Set `visibility = 'sub_tenant'` when `sub_tenant_id IS NOT NULL`, else `'granted'` — **workspace-root objects are only visible in D1 when an explicit grant exists**, never exposed workspace-wide to sub-tenants.
   - **Field-level projection (resolved, was Open Item #3):** the sync pushes the **full sanitized non-internal payload** (one row per entity keeps the version guard intact) *plus* a trimmed mirror of `object_role_policies` → `_specy_role_policies (scope_key, role_name, read_paths only — no write_paths)`, refreshed on `edge.sync.policy` events and during reconcile. The client app filters `payload_json` by its `app_users.tenant_roles_json` against the mirrored `read_paths` before serving. `read_paths` are deny-by-default-when-present per the existing core semantics (`project_object_data`); write_paths are never mirrored because D1 is a read-only mirror. The dot-path filtering helper is plugin-owned code in the PluraDash repo (documents the semantics; imports nothing from core internals). **The projection must execute inside the client app's Edge Worker before the HTTP response is built — never in the browser** — because `_specy_entries.payload_json` holds the full unprojected payload (see ED-10).
3. **Idempotent version-guarded upsert in D1:**

```sql
INSERT INTO _specy_entries
  (entity_type, entity_id, slug, sub_tenant_id, visibility, payload_json, version, synced_at)
VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
ON CONFLICT (entity_type, entity_id) DO UPDATE SET
  slug = excluded.slug, sub_tenant_id = excluded.sub_tenant_id,
  visibility = excluded.visibility, payload_json = excluded.payload_json,
  version = excluded.version, synced_at = excluded.synced_at
WHERE excluded.version >= _specy_entries.version;
```

   Grant sync replaces the entity's `_specy_entry_grants` atomically in one D1 batch (`DELETE WHERE entity_type=? AND entity_id=?` then `INSERT`s).

4. **Error & auth handling:** Cloudflare `401`/`403` → mark the affected `pluradash.edge_databases` rows `status = 'auth_error'` + `last_error` (the token lives in Secrets Store; the admin connections card surfaces the same state via live verification), pause retries (no dead-letter storm). Transient `5xx`/`429` → Queue retry with backoff; after max retries record `last_error`, mark `sync_error` (recoverable via reconcile).

**Full reconciliation (`edge.sync.reconcile`):** on initial creation, manual *"Jetzt synchronisieren"*, and the wired `system.scheduled` daily sweep. Diffs `(entity_type, entity_id, version)` Postgres ↔ D1: upserts missing/outdated entries, prunes deleted/unpublished entries, refreshes `_specy_entry_grants` and `_specy_role_policies`.

---

## 4. Compatibility & Security Invariants

| # | Invariant | Enforcement |
| --- | --- | --- |
| **ED-1** | Core contains zero Cloudflare D1 SDK/API calls and zero `pluradash.*` references | Core only emits generic queue events + owns the queue binding; verified by review/lint |
| **ED-2** | Platform D1 API token never exposed to browsers, logs, or non-super-admins | Lives only in Cloudflare Secrets Store (`SS_PLURADASH_D1_API_TOKEN` build-time binding — never in Postgres, never in manifests, never a UI field); GET/test return status only |
| **ED-3** | Sub-tenant SSO identities can never view, create, sync, or delete an Edge-DB | All Edge-DB routes require `specy-console` + `sub_tenant_id IS NULL` + `is_tenant_admin = true` |
| **ED-4** | Max 1 active Edge-DB per account and 1 per workspace | Partial `UNIQUE` indexes on `(owner_user_id)` / `(tenant_id)` where `status <> 'deleted'` |
| **ED-5** | Draft pages and ungranted root objects never leak into D1 | Sync consumer drops drafts; root objects sync as `visibility = 'granted'` and require a matching `_specy_entry_grants` row |
| **ED-6** | Out-of-order queue retries never overwrite newer publishes | `WHERE excluded.version >= _specy_entries.version` on every upsert |
| **ED-7** | `delete_sub_tenant()` purges or detaches mirrored D1 rows and grants | `edge.sync.sub_tenant_purge` event deletes matching `_specy_entry_grants` and updates/deletes `_specy_entries` (per `contentMode`) |
| **ED-8** | Deleting an Edge-DB never deletes Postgres content | Teardown touches only Cloudflare D1 + `pluradash.edge_databases` |
| **ED-9** | No page/object/policy edit is ever silently skipped | Outbox triggers cover every SPA→PostgREST write path — `pages`, `delete_sub_tenant()`, `object_role_policies` (C-2/C-8); 1-minute pg_cron/pg_net drain with `FOR UPDATE SKIP LOCKED`; reconcile as backstop |
| **ED-10** | Unprojected object payloads never reach the browser from an Edge-DB | `_specy_entries.payload_json` holds the full payload; `read_paths` filtering runs **server-side in the client app's Edge Worker** (using `_specy_role_policies` + the caller's roles) before any HTTP response — never client-side |
| **ED-11** | A live Cloudflare D1 database is never orphaned by a Postgres-side workspace deletion | Plugin-owned `BEFORE DELETE` trigger on `public.tenants` (function in the `pluradash` schema, dropped by the downmigration) blocks deletion while an **active** Edge-DB exists; tombstone-only workspaces cascade cleanly |
| **ED-12** | A crashed/timed-out provisioning run never permanently consumes the quota slot | Stale `provisioning` rows (`provision_started_at` older than 5 min) are tombstoned — retried create sweeps the caller's own rows first; the `system.scheduled` sweep covers the no-retry case; rows with a recorded `cf_database_id` get a best-effort Cloudflare cleanup first |

---

## 5. Phased Implementation Plan

| Phase | Repo | Deliverables |
| --- | --- | --- |
| **1: Admin D1 Connection** | PluraDash only | `secrets_store_secrets` intent (`SS_PLURADASH_D1_API_TOKEN`) in `plugin.json`; binding-reading verify service + status/test routes; manifest-driven status card. *No core change (C-1), no migration.* |
| **2: Edge-DB Feature & Migrations** | PluraDash | `pluradash.edge_databases` migration (+down, partial unique indexes); `edge-db-migrations/` (`0001`, `0002`, manifest); entitlement+quota gate; create/migrate/delete routes; German UI page. |
| **3: Core Queue Events** | Specy Core | Queue binding + consumer + `* * * * *` cron trigger in `wrangler.default.jsonc` (queue name placeholder filled by setup); `enqueueCoreQueueMessage(env, payload)` helper; `edge_sync_outbox` migration + triggers for ALL entity paths (`pages`, `objects` incl. RPC writes, `entry_access_grants`, `object_role_policies`, `sub_tenants` purge — uniform outbox, C-2/C-8/C-11) with `SKIP LOCKED` claim RPCs; `scheduled()` drain + `system.scheduled` wiring (+ `hooks:sync`, docs); change record in `/specs/changes/`. |
| **4: Sync Consumer & Reconciler** | PluraDash | `queue.message` handler for `edge.sync.*` (incl. `edge.sync.policy`), version-guarded D1 batches, `sub_tenant_purge` handler, `_specy_role_policies` sync + client-side read-path contract doc (Edge-Worker-side projection), full reconciler + manual sync UI. |

---

## 6. Test & Verification Plan

- **D1 token management (build-time secret, C-10):** binding present + valid token with D1 scope → `status = 'active'`; binding present but token invalid/wrong scope → `auth_error` with German error (no persistence step to fail); binding absent → `unconfigured` with setup hint; non-super-admin → `403`; secret rotation in Secrets Store → next GET/test reflects the new value without redeploy.
- **Entitlement & quota (per C-4):** unentitled admin → `403`; entitled via `pluradash.tenant_entitlements` claim → pass; `is_support()` without entitlement → pass (internal staff); sub-tenant token → `403`; 1st Edge-DB → `201` + `0001`/`0002` applied + config seeded; 2nd attempt (same owner or same tenant) → `409`; failed migration during create → Cloudflare D1 cleaned up, quota freed.
- **Lifecycle edge cases:** workspace deletion with an active Edge-DB → rejected by the plugin trigger (fail-safe); with only tombstones → succeeds, rows cascade; owner transfer onto an owner who already owns an Edge-DB → `409` (`ERRCODE '23505'` from the plugin trigger); Worker crash mid-provisioning → stale `provisioning` row tombstoned by retry or scheduled sweep (`> 5 min`, `provision_started_at`), quota slot freed; active-row `auth.users` deletion → blocked with **SQLSTATE `23514`** (`edge_databases_owner_required` CHECK), tombstone-only deletion succeeds.
- **D1 SQL templates:** local SQLite runs `0001`+`0002` twice (idempotency), validates SSO + grant-lookup fixtures: public page ✓, own `sub_tenant_id` object ✓, granted object ✓, ungranted root object → 0 rows, other sub-tenant's object → 0 rows; `read_paths` filtering matches core `project_object_data` semantics on fixture payloads.
- **Queue sync & drift:** publish page → appears in `_specy_entries` **within ~1 minute** (worker-cron drain); unpublish → removed; older `version` retry → ignored; grant revoked → removed; `read_paths` tightened → `_specy_role_policies` updated without waiting for reconcile (ED-9); `delete_sub_tenant(reassign|delete)` → mirrored rows/grants updated; concurrent drains never double-enqueue (`SKIP LOCKED` test); SPA→PostgREST page edit drains via outbox; full reconcile restores a manually deleted D1 row and removes an orphan; Cloudflare `401` → `auth_error` without infinite retries.
- **Projection placement:** Edge Worker returns projected JSON for a restricted role; fetching `_specy_entries.payload_json` directly (no worker) is documented as unsupported/insecure by contract (ED-10).

---

## 7. Former Open Items — Resolved Against Code (2026-12-22)

1. ~~"Paid customers with support claim"~~ → **Resolved (C-4).** Composition: `is_tenant_admin` (root) **AND** (PluraDash entitlement from its own `pluradash.tenant_entitlements` via the existing plugin-claims resolver → `entitlements` JWT claim, checked fail-closed like `hasEntitlement()`/K10 **OR** platform `support` role for internal staff). Core never encodes billing; the exact entitlement key is a plugin-owned decision recorded in the PluraDash repo.
2. ~~Direct PostgREST writes on `pages`/`objects`~~ → **Resolved (C-2).** `objects` (and grants) flow through `/api/` Hono routes → direct enqueue. `pages` flow directly SPA→PostgREST → the `edge_sync_outbox` trigger + drain is **required** (also covers `delete_sub_tenant()`).
3. ~~Object field-level projection~~ → **Resolved (C-5).** Mirror the full sanitized payload + read-only `read_paths` policy mirror (`_specy_role_policies`); the client app applies filtering with its own RBAC. No per-caller projection in the sync path; `write_paths` never leave Postgres.

With these frozen, Phase 1 (manifest-driven D1 connection card + token routes, plugin-only) can start immediately.

---

## 8. Rewrite Plan (2026-12-23): Write-time Webhook Sync & Native Core Content Tables

> **Status:** Approved rewrite — not yet implemented.
> **Supersedes:** the §3.4 drain mechanism (C-9/C-11 minute-cron), the `* * * * *` cron trigger as the drain driver, and the bundled `0002_specy_sync_mirror.sql` generic mirror schema.
> **Keeps unchanged:** the Core↔Plugin responsibility split (§1), the generic `EdgeSyncMessage` envelope, the queue binding, `claim_edge_sync_outbox()` / `SKIP LOCKED` semantics, the version guard (ED-6), and every security invariant in §4 except where reworded below.

### 8.1 Why (verified against the shipped implementation)

1. **Idle cost.** The implemented drain runs on a minute-cron and executes `claim_edge_sync_outbox()` **every minute — even when the outbox is empty** (prune scan + claim scan against `public.edge_sync_outbox`, 1440×/day, idle or not). That defeats the point of a trigger-captured outbox: *no actions must mean no read and no write*.
2. **Latency.** A write-to-D1 propagation takes up to 60 s (outbox → cron tick → queue → consumer). The mutation is already captured at write-time by the triggers — only the dispatch waits for the next tick.
3. **No native core content shape.** The bundled D1 migrations have **no tables for pages, page schemas or objects**. The consumer mirrors everything into the opaque `_specy_entries (entity_type, entity_id, payload_json)` row — client apps must parse JSON blobs instead of querying native tables, and a fresh Edge-DB does not reflect Specy core features out of the box.
4. **≈1440 queue messages/day per active Edge-DB (observed).** Root cause verified in `plugins/pluradash/api/edgeSyncConsumer.ts`: `runEdgeDbScheduledSweep()` enqueues a `edge.sync.reconcile` for **every active Edge-DB on every minute-cron tick** — with no daily gate — so one active Edge-DB alone generates a full D1 diff-reconcile per minute. The drift backstop is only needed **daily**; per-minute execution turns it into the single largest source of queue and D1 API volume.
5. **Missing RLS on `public.edge_sync_outbox`** (fixed 2026-12-23): the outbox is a security-relevant content event log and must expose read visibility to the Edge-DB owners (workspace admins) and super-admins only — enforced now in the core migration (see W-14).

### 8.2 Rewrite 1 — Write-time webhook sync (W-1…W-8)

The outbox triggers stay exactly as they are: capturing the change **at write-time** into `public.edge_sync_outbox` is already correct and atomic with the user's transaction. What changes is the *dispatch*: instead of waiting for a cron tick, the outbox itself notifies the Worker via a webhook the instant a row is inserted.

- **W-1 — Webhook dispatch trigger (pg_net).** A new AFTER INSERT trigger `trg_edge_sync_outbox_notify` on `public.edge_sync_outbox` calls `net.http_post()` (Supabase-bundled `pg_net`, fire-and-forget) against the core Worker endpoint `POST {edge_sync.webhook_url}/api/edge-sync/flush` with `Authorization: Bearer <edge_sync.webhook_secret>`. **Debounce by coalescing:** the trigger fires only when the freshly inserted row is the *only* pending row (`select count(*) from edge_sync_outbox where sent_at is null` = 1); a write burst therefore produces one flush call per burst, and a concurrent double-fire is harmless (the flush is idempotent).
- **W-2 — Flush endpoint (core route, no new hook target).** `POST /api/edge-sync/flush` verifies the bearer secret against `public.system_config ('edge_sync', 'webhook_secret')`, then reuses the unchanged `drainEdgeSyncOutbox()` path: claim ≤ 100 rows via `claim_edge_sync_outbox()` (`FOR UPDATE SKIP LOCKED` retained — concurrent flushes take disjoint sets), enqueue onto `EDGE_SYNC_QUEUE`, mark sent. Bounded, idempotent, no data access.
- **W-3 — Secret threat model.** The flush endpoint can only trigger a drain of rows **already persisted in Postgres** — it reads no content, exposes nothing, and its worst-case abuse is a harmless no-op drain. The secret is therefore stored in `system_config` (SQL-readable by the trigger function — no managed-secrets decryption dependency inside the trigger) and is documented as a low-sensitivity dispatch secret. Rotation: `system_config` upsert + next trigger fire picks it up.
- **W-4 — Configuration keys (setup-owned).** `system_config ('edge_sync', 'webhook_url')` (the deployed Worker origin — same wizard pattern as `mail.edge_function_url` / `webhooks.edge_function_url`) and `('edge_sync', 'webhook_secret')` (random 32-byte token, generated by `first-time-setup.mjs` at deploy time, also handed to the Worker as a `vars` entry so the route can compare without a DB read per flush — DB read only on cache miss).
- **W-5 — Durability without a cron.** pg_net is fire-and-forget: if the POST fails (network blip, Worker cold start), the outbox row simply stays unclaimed. Self-healing is structural — **every subsequent write flushes all pending rows**, and the daily reconcile sweep remains the backstop for a tenant that never writes again (ED-9 unchanged). No cron is needed for drain correctness.
- **W-6 — Cron removal (bounded residual).** The `* * * * *` cron is removed as the drain driver. One **low-frequency cron (`0 * * * *`, hourly)** is retained solely to fan out `system.scheduled` — plugin sweeps (stale-provisioning recovery, daily reconcile) cannot run from a webhook because nothing fires a webhook when nothing is written. That is 24 bounded sweep dispatches/day, replacing 1440 outbox queries/day; the drain itself becomes strictly write-time. **Daily gate (fixed 2026-12-23 in the plugin sweep):** the scheduled reconcile is enqueued only when the Edge-DB's `last_reconciled_at` is older than 24 h — combined with the write-time flush this reduces steady-state queue volume for one active Edge-DB from ≈1440 messages/day to **≤1 reconcile/day + per-write entity events**.
- **W-7 — pg_net fallback.** Operators on images without pg_net set `system_config ('edge_sync', 'webhook_mode') = 'cron'` and re-enable the minute cron; the default and only supported configuration is `'webhook'`. The flush route is harmless in cron mode (the cron may simply call the same endpoint).
- **W-8 — In-route writes unchanged.** `objects`/`entry_access_grants` already enqueue directly in-route at write time — outbox rows for those paths exist only for the trigger-uniformity guarantee and now flush instantly too.

**Files (planned):** `migrations/202612230001_edge_sync_webhook_dispatch.sql` (extension, notify trigger, config keys, all idempotent, downmigration in `migrations/down/`) · `api/routes/edgeSyncFlush.ts` + mount in `api/index.ts` · `scripts/lib/first-time-setup.mjs` (URL + secret generation, `edge_sync.webhook_mode`) · `wrangler.default.jsonc` (cron `* * * * *` → `0 * * * *`) · `api/lib/queueEvents.ts` (unchanged; exported for the flush route) · change record + `specs/platform/webhooks.md` cross-reference + `specs/agents/plugin-hooks.md` (§2.3 dispatch-point note for `system.scheduled`: hourly).

### 8.3 Rewrite 2 — Native core content tables in the Edge-DB (W-9…W-13)

The Edge-DB gets Specy's core content model as **first-class, natively named SQLite tables**, so a client app (and any agent reading the MCP-exposed spec) works with the same data model out of the box instead of an opaque mirror.

- **W-9 — New bundled D1 migration `0003_specy_core_content.sql`:**
  - `page_schemas (id, tenant_id, name, slug, description, schema, slug_structure, is_default, updated_at)` — schema mirror so client apps can render/validate against the real page schema.
  - `pages (id, tenant_id, sub_tenant_id, schema_id, name, slug, status, content, published_at, updated_at, version, visibility)` — column-for-column subset of the Postgres `pages` shape (same names as core).
  - `objects (id, tenant_id, sub_tenant_id, name, slug, description, schema, data, status, requires_auth, api_enabled, updated_at, version, visibility)` — same as core `objects`.
  - `version` follows the existing guard semantics: pages use epoch seconds of `updated_at`, objects use their real version column (W-11). `visibility` ('public' | 'granted' | 'sub_tenant') is a denormalized aid mirroring the current `_specy_entries` semantics.
  - `_specy_entry_grants` and `_specy_role_policies` remain unchanged (they are already access primitives, not opaque payloads).
- **W-10 — `_specy_entries` is retired.** It is a pure cache derived from Postgres, one day into rollout, with zero external consumers — `0003` drops it (`DROP TABLE IF EXISTS _specy_entries`). No data migration: the post-migrate reconcile repopulates the new native tables from Postgres.
- **W-11 — Consumer rewrite (`edgeSyncConsumer.ts`).** `edge.sync.entity` upserts real columns into `pages`/`objects` (same version guard, `WHERE excluded.version >= <table>.version`, ED-6 unchanged); `edge.sync.reconcile` diffs per table; `edge.sync.grant`/`.policy`/`.sub_tenant_purge` keep their semantics. Visibility rules unchanged: published pages only, root objects only with an explicit grant (ED-5), drafts/unpublish → row delete.
- **W-12 — Upgrade path.** `migrateEdgeDb` auto-enqueues a full `edge.sync.reconcile` after applying `0003` (checksum recorded in `_specy_migrations`), so existing Edge-DBs repopulate without operator action.
- **W-13 — ED-10 unchanged.** `pages.content` / `objects.data` hold the full sanitized non-internal payload; read-path projection (`_specy_role_policies` × caller roles) still executes **server-side in the client app's Edge Worker**, never in the browser.
- **W-14 — Outbox RLS (implemented 2026-12-23, `202612220003`).** `public.edge_sync_outbox` enables RLS with read-only policies: super-admins see all rows (`is_super_admin()`); a workspace admin (Edge-DB owner) sees the rows of their own workspace (`is_tenant_admin((message->>'tenantId')::uuid)`, regex-guarded against malformed tenantId values). No write policies — writes happen only via the Worker's service role (RLS-exempt), so the drain is unaffected; tenant-admin visibility is strictly read-only.
- **W-15 — Feature selection + extensibility hook (implemented 2026-12-23).** The Edge-DB is feature-composable: the create dialog (German) offers *Seiten* (locked — page schemas always included), *Objekte*, and under *Authentifizierung* *Pluracon SSO* (default on; un-ticking warns that no authentication is installed by default). Extensibility: the core hook target **`edgeDb.features`** (api · transform/collector · wired) lets plugins contribute features with their own bundled D1 migrations (namespaced `<pluginId>.*`, fail-closed collector, deduped-by-version application); contributions materialize into the extensible `pluradash.edge_db_features` registry (plugin_id column, per-provider prune). Selection drives the applied migrations, `edge_databases.enabled_features` and `sync_entities` (no event cost for unticked features). Bundled migrations re-numbered per feature: 0001 baseline (always), 0002 SSO, 0003 content-access, 0004 pages(+schemas), 0005 objects.
- **W-18 — Polymorphic trigger field access + synchronous initial backfill (implemented 2026-12-23).** Two deployment-review bugs: (1) `edge_sync_entity_event()` read `v_row.version` inside a CASE branch — plpgsql resolves record field references at PLAN time against the record's tuple descriptor, so the branch guard does NOT protect it → **every pages write failed with 42703** (`record "v_row" has no field "version"`). Fixed via JSON extraction (`to_jsonb(v_row)->>'version'` — runtime resolution on either record shape); the migration re-applies by checksum drift. (2) The initial backfill of existing published content relied on the queued reconcile (queue-dependent, failures invisible). Provisioning and `migrateEdgeDb` now run a **direct, synchronous reconcile** (`runDirectReconcile`) — the existing pages/schemas/objects land in the fresh Edge-DB within the create request, and failures surface as `sync_error` + `last_error` instead of vanishing into the queue.
- **W-17 — Registry rows are HARD-DELETED, never tombstoned (implemented 2026-12-23).** Teardown (`DELETE /edge-db`), provisioning rollback and the stale-provisioning sweep now **remove** the `pluradash.edge_databases` row outright (previously: `status = 'deleted'` tombstone). The registry is metadata, not content — the user deletes a database and expects it gone; the quota slot frees identically and `edge_db_migrations` rows cascade via the FK (ED-8: Postgres *content* is never touched). The `deleted` status value remains in the schema CHECK for backwards compatibility but is no longer written.
- **W-16 — Postgres-side migration manifest (implemented 2026-12-23).** `pluradash.edge_db_migrations` records which migrations were applied to each Edge-DB and **from where** — a migration may come from the standard feature bundles (`source = 'feature'`, attributed to the contributing plugin/feature via `source_plugin_id`/`source_feature_key`) or from a different origin entirely (`'manual'`/`'custom'` reserved). Complements the D1-side `_specy_migrations` journal (which stays authoritative for the schema state). RLS: select policy for the **tenant admins of the workspace** (the Edge-DB's effective owners — they are the client creating it: `is_tenant_admin(edb.tenant_id)`, plus the row-level `owner_user_id` and the standard support/super-admin cross-tenant visibility); no write policies (engine writes via the service role); the manifest route is gated by the same `assertEdgeDbAccess` audience. The migrations log renders in the Edge-DB page (Migrationsverlauf: version, name, source badge, plugin, applied-at).

### 8.4 Invariants (delta)

| # | Invariant (rewritten/added) | Enforcement |
| --- | --- | --- |
| **ED-9′** | No page/object/policy edit is ever silently skipped | Write-time capture (triggers, unchanged) + write-time webhook flush + next-write self-heal (W-5) + daily reconcile backstop |
| **ED-14** *(new)* | An idle outbox produces **zero** database reads and writes | No drain cron; the notify trigger fires only on outbox INSERT; the residual hourly cron dispatches plugin sweeps only (W-6) |
| **ED-15** *(new)* | A provisioned Edge-DB contains Specy's native content model (`pages`, `objects`, `page_schemas`) out of the box | Bundled `0003` migration applied at provision; mirror retirement W-10 |

All other invariants (ED-1…ED-8, ED-10…ED-12) carry over unchanged.

### 8.5 Implementation phases

| Phase | Repo | Deliverables |
| --- | --- | --- |
| **R1: Write-time webhook flush** | Core | `202612230001` migration (+down), flush route, setup URL/secret/mode wiring, cron `* * * * *` → `0 * * * *`, docs + tests + change record |
| **R2: Native content tables** | PluraDash | `0003_specy_core_content.sql`, consumer rewrite, reconcile per table, migrate→reconcile upgrade, UI schema-version display unchanged |
| **R3: Verification & docs** | Both | Test matrix below, `specs/changes/` record, hook-registry note (`system.scheduled` dispatch point now hourly) |

### 8.6 Test & verification plan

- **Idle = zero cost:** with no writes over a 5-minute window, no query touches `edge_sync_outbox` (cron removed; notify trigger only fires on INSERT).
- **Write-time latency:** publish a page → `net.http_post` fires in-transaction-adjacent → flush claims the row → queue → consumer updates D1 `pages` within ~1–2 s (vs ≤60 s today).
- **Burst coalescing:** 20 rapid page edits → one flush call drains all 20 rows (debounce) or a few overlapping idempotent flushes; no double-enqueue effects (SKIP LOCKED + version guard).
- **Failure self-heal:** simulate a failed webhook (block Worker URL) → row stays unclaimed → next write's flush drains both rows; daily reconcile restores a tenant that never writes again.
- **Flush auth:** wrong/missing bearer → `401`; leaked secret abuse → harmless no-op drain (documented threat model, W-3).
- **pg_net fallback:** `webhook_mode = 'cron'` → minute drain behaves exactly as today.
- **Native tables:** provision a fresh Edge-DB → `0003` applied → reconcile populates `pages`/`objects`/`page_schemas`; client query fixtures: published page ✓, own `sub_tenant_id` object ✓, granted object ✓, ungranted root object absent ✓, other sub-tenant's rows absent ✓; `_specy_entries` no longer exists.
- **Upgrade:** existing Edge-DB runs `migrate` → `0003` applied + auto-reconcile repopulates; checksum recorded.
- **Sweep cadence:** stale `provisioning` recovery and daily reconcile still fire via the hourly `system.scheduled` fan-out.

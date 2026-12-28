# Project Resource Bindings, Super-Admin Overview & PluraDash Edge-DB Wiring

> **Status:** **Implemented (dev) 2026-12-26 — B1–B4**; live Postgres/Cloudflare/GitHub verification pending. Supersedes the 2026-12-26 draft titled “Specy Bindings System, Super-Admin Overview & PluraDash Edge-DB Wiring”.
> **Date:** 2026-12-26 (code audit, revision and implementation)
> **As-built contract:** [`../platform/project-resource-bindings.md`](../platform/project-resource-bindings.md). Implementation uses `provider_sync`/`explicit_verify` RPC modes, plugin-owned transactional lifecycle RPCs, `packageJsonPatch` + package baseline hashes, `compilerVersion` receipts, and the new `packages/edge-runtime` workspace. Real GitHub Actions secret delivery remains deferred because native D1 needs no runtime token.
> **Scope:** Cross-boundary feature — Specy Core (provider-agnostic project-resource schema, build-time provider registries, Core services/hooks, super-admin overview API & UI) + PluraDash plugin (`pluradash.cf_d1`, Edge-DB ↔ binding lifecycle, `pluradash.github_app` deploy-target integration).
> **Builds on:** [Managed Edge-DBs](managed-edge-dbs-content-sync.md), [Core Hooks Registry](../platform/core-hooks-registry.md), [Hook Registry Runtime Tiers](hook-registry-runtime-tiers.md), [Binding Intent & Provisioning System (BIPS)](../platform/binding-management.md), [PluraDash R2 Sync Engine](../features/pluradash-r2-sync-engine.md).

---

## 0. Code-verified audit of the original draft

The draft's provider-agnostic direction is sound, but several assumptions do not match the repository. The revisions below are mandatory, not optional cleanup.

| # | Draft assumption | Verified reality and evidence | Revision |
|---|---|---|---|
| A-01 | A greenfield “bindings system” can use the existing binding terminology without qualification | **BIPS already exists**: plugin `wrangler_intents`, deterministic per-environment resolution, `.bindings-ledger.json`, provisioning, wrangler injection and remote drift checks (`specs/platform/binding-management.md`, `scripts/lib/binding-intents.mjs`, `scripts/lib/plugin-workspace.mjs`). | Name the new layer **Project Resource Bindings**. It governs customer-project resources and deploy compilation; it does **not** replace or duplicate BIPS, which governs the Specy Worker's own infrastructure. |
| A-02 | `project_key` can remain an undefined logical identifier until a `public.projects` table exists | There is **no `public.projects` table and no existing `project_key` contract**. The persistent app identity is `pluradash.workspace_repos` (`id uuid`, `workspace_id`, GitHub repo identity, `default_branch`) in `plugins/pluradash/migrations/020_create_workspace_repos.sql`. R2 `manifest.json` files are per-user/per-session staging caches, not authoritative project identities. | Freeze `project_key` as an **opaque, stable text identifier**. PluraDash uses `workspace_repos.id::text`; Core never parses it. PluraDash validates the repo ↔ tenant ↔ project relationship on every link/resolve/deploy. A future Core project registry can backfill a FK without changing the external binding contract. |
| A-03 | Multiple projects in one workspace may share the workspace Edge-DB and namespace only their app tables | The current quota is **one non-deleted Edge-DB per workspace** (`ux_edge_databases_active_tenant`, migrations 036/037). The sync consumer mirrors the workspace's content into one D1. Native `pages`, `objects`, and `page_schemas` have **no `project_key`/project dimension**, and `_specy_project_config` has one `expected_tenant_id`. `_specy_entries` no longer exists. | **Deny sharing in this plan.** Enforce one non-detached project binding per Edge-DB per tenant. Multi-project sharing requires a separate data-model plan covering project IDs in every mirrored table, sync queries, grants, config, quota and client authorization. |
| A-04 | `config_json.edge_database_id` alone is enough to enforce lifecycle and cardinality | A JSON pointer cannot provide a portable uniqueness constraint, and a second PluraDash link table would introduce cross-table consistency problems during Core-initiated detach. Plugin migration validation also rejects new plugin DDL on `public.*` tables (`scripts/lib/migration-validation.mjs`). | Add provider-agnostic `provider_resource_id` and `resource_sharing` columns. A partial unique index enforces exclusive resources. PluraDash stores `edge_databases.id` there; `config_json` holds only additional non-secret options (empty for the initial D1 provider). |
| A-05 | `isolation_mode: sub_tenant \| workspace` is an existing Edge-DB setting | No such column or behavior exists in `pluradash.edge_databases` or the D1 migrations. Sub-workspaces already exist inside the workspace mirror via `sub_tenant_id`. | Remove `isolation_mode` from the initial provider schema. Do not invent a second isolation model. |
| A-06 | Edge-DB deletion leaves a `deleted` tombstone | Current `deleteEdgeDb()`, provisioning rollback and stale-provisioning recovery **hard-delete** the registry row. The `deleted` CHECK value remains but is no longer written (`plugins/pluradash/api/edgeDbService.ts`, `edgeSyncConsumer.ts`; change record `2026-12-23-edge-db-feature-selection.md`). | Make teardown an idempotent state machine: Cloudflare DELETE (404 counts as already absent) → mark linked Core bindings `detached` → hard-delete the Edge-DB row. A failure leaves a retryable `deleting` row. |
| A-07 | `core.octokit_git` is an appropriate first deploy-path key | Octokit and the GitHub App implementation live in **PluraDash** (`plugins/pluradash/api/githubAuthService.ts`, `api/sync/`). Core namespace ownership reserves `core.*` for Core-owned implementations. | Use **`pluradash.github_app`**. Rename the draft's `DeployPathPlugin`/`deploy.paths` to **`DeployTargetProvider`/`bindings.deployTargets`**, avoiding confusion with BIPS `deployment_path`. |
| A-08 | The existing deploy flow accepts an R2 tarball, strips control files and commits the result | The current engine synchronizes GitHub ↔ per-session R2 trees. `pushDev()` performs a retried blob-level 3-way merge onto `dev`; `deployProduction()` merges the already green-built `dev` commit into the production branch and snapshots it (`plugins/pluradash/api/sync/engine.ts`, `routes.ts`, `deployGate.ts`). ZIP is only a download/portability format (`zip.ts`, `GET /sync/archive`). There is no tarball deploy compiler. | Integrate compilation **before the dev commit/build** into the existing tree/merge flow. Production verifies the compilation receipt and merges the exact green commit; it must not recompile after the build gate. Legacy repositories remain unchanged unless explicitly opted in. |
| A-09 | Strip `wrangler.*` and merge a provider patch is a complete trusted-config design | Stripping the only wrangler file would remove `name`, `main`, compatibility and asset settings. Current save rules block `.env`, `.dev.vars`, `.git`, `.pi` and `node_modules`, but **not** `wrangler.*`, workflows or `.specy/generated/*` (`specs/features/pluradash-r2-sync-engine.md`). | Require a target-owned, validated baseline (captured at super-admin opt-in and hashed in `target_config`), deterministic patch merging by binding handle, and protected-path enforcement before any dev build. |
| A-10 | `@specy/edge-runtime` and `scopedDb` adapter glue already exist | No such package, import, workspace or generated adapter exists in the repository. Only the unrelated transitive `@edge-runtime/vm` package appears in the lockfile. | **B4 is blocked** until the adapter package/repository and its security contract (tenant pinning, JWKS verification, ED-5/ED-10 projection) are designed and implemented. B1–B3 must not emit imports to a nonexistent package. |
| A-11 | `requireAnyJwtRole(['super-admin'])` implements the required console + root-scope gate | It checks only the role (`api/lib/auth.ts`). Audience and root scope are separate; `runtimeActions.ts` demonstrates explicit checks. Several older admin routes do not compose all three checks. | Add a dedicated guard requiring **super-admin role + non-legacy `specy-console` audience + `sub_tenant_id IS NULL`** on every new overview route. UI hiding remains secondary. |
| A-12 | Provider cards can show “Core / Tier 1 / Tier 2” as a provider trust badge | Runtime tiers describe **how a hook is exposed**, not the trust level of a build-time plugin. Imperative `transform`/`observer` hooks remain build-time only (`specs/plans/hook-registry-runtime-tiers.md`). | Remove `tier` from `ProviderHealth`. Show **Core** or **Plugin** plus `pluginId`. Both new targets are build-time `transform` collectors; neither is runtime-tier exposed. |
| A-13 | Core currently contains zero Cloudflare API calls and zero vendor SDK dependencies | Core already calls Cloudflare in `api/routes/secrets.ts` and in BIPS scripts; root `package.json` also contains plugin-installed Octokit packages. | Scope the EUPL invariant to the **new binding/admin modules**: no Cloudflare/D1/GitHub vendor calls, no `pluradash.*` SQL and no hardcoded `pluradash.*` provider keys there. Do not claim a repository-wide absence. Static tests scan those owning files, not the root dependency manifest. |
| A-14 | K10 `hasEntitlement(...) OR is_support()` is the current Edge-DB entitlement check | Current Edge-DB creation uses `assertEdgeDbAccess()` plus the per-account allowance model: super-admin unlimited, support at least one, others per `pluradash.edge_db_allowances`; the DB trigger enforces creation quota (`edgeDbService.ts`, migration 037). K10 protects runtime actions, not this flow. The quota trigger is INSERT-only. | Do not substitute K10. Preserve current semantics: allowance gates **creation**; deploy resolution validates the existing Edge-DB row, status, tenant and external resource. Retroactive allowance revocation is a separate product decision, not silently introduced here. |
| A-15 | A successful platform health check can immediately mark every `auth_error` Edge-DB active | Current `getD1ConnectionStatus()` is a stateless probe; no recovery loop exists. Queue processing excludes `auth_error` rows. A token/list success does not prove each database still exists or is writable. | Keep `checkHealth()` side-effect-free. Recovery is a separate, explicit operator action that verifies each affected Edge-DB with a bounded direct reconcile before marking it and its binding ready. GET/overview requests never recover or mutate resources. |
| A-16 | The draft schema already supports cached provider health | It has no provider-health persistence. | Add a small provider-agnostic `binding_provider_health` cache, written only after explicit checks. Overview reads cache + runtime registry and performs no external calls. |
| A-17 | `describeBinding()` can enrich every list row with live external lookups | That would create N+1 Cloudflare calls and make a read endpoint mutate/fail unpredictably. | `describeBindings()` is a safe, batched projection with no vendor calls. `verifyBinding()` is the explicit external verification operation. List pagination is capped and unknown providers are flagged in the response without rewriting rows on GET. |
| A-18 | Blacklisting keys named `token`/`secret`/`password` proves `config_json` is secret-free | Nested credentials, connection strings, PEM data and innocuously named fields bypass a simple blacklist. | Provider Zod schemas are strict allowlists and the primary boundary. Core adds recursive key/value screening, response DTO allowlists, artifact screening and canary tests. `secret_ref` is never dereferenced by generic Core code. |
| A-19 | The handle regex in the draft is correct | `^[A-Z][A-Z0-9_]{1,63}$` unintentionally rejects a one-character handle. | Use `^[A-Z][A-Z0-9_]{0,63}$` (1–64 characters), consistently in SQL, manifest validation and provider contracts. |
| A-20 | Core migrations live in `supabase/migrations/<ts>_...` and need no registration | This repository uses `migrations/` and `MIGRATION_ORDER_CORE` in `scripts/lib/migration-order.mjs`; the catalogue repair RPC must remain last. Plugin migrations require matching downmigrations. | Use `migrations/202612260001_project_resource_bindings.sql`, registered above the repair tail. PluraDash work uses its next plugin migration plus matching downmigration in its own repository. |
| A-21 | All Managed Edge-DB plan safeguards are present in code | The 2026-12-23 rewrite and feature selection are implemented, but the older plan header is stale. Searches of plugin migrations 036–039 found **no workspace-delete guard on `public.tenants` and no owner-transfer re-stamping trigger**, although the older plan describes them. | Do not rely on those plan-only safeguards. They are recorded as pre-existing lifecycle gaps in §12; this plan neither claims nor silently repairs them. |
| A-22 | A platform D1 token is a per-binding `secret_ref` | `SS_PLURADASH_D1_API_TOKEN` is a **platform-level** Secrets Store intent already declared in `plugins/pluradash/plugin.json`; `CF_ACCOUNT_ID` is a Worker var. Native D1 bindings need no runtime API token. | Reuse the existing platform credential for provisioning/verification/sync. Initial D1 binding rows have `secret_ref = NULL`; no D1 token is returned by `resolveForDeploy()` or written to a client repo. |
| A-23 | The proposed admin page path and navigation already exist | There is no `src/pages/admin/` directory. Admin pages live at `src/pages/Verwaltung*.tsx`; routes are registered lazily in `src/App.tsx`, with cards in `src/pages/Verwaltung.tsx`. | Use `src/pages/VerwaltungBindings.tsx`, a lazy `/admin/bindings` route with `requiredRole="super-admin"`, and an explicitly super-admin-filtered card. All new UI copy is German. |
| A-24 | GitHub Actions secret synchronization already exists | No Actions-secret client or `syncSecrets()` implementation was found. The initial D1 provider needs zero runtime secrets. | Specify the secret channel and test it with fake providers, but defer a real GitHub Actions secret sync until a concrete secret-bearing provider requires it. |

---

## 1. Frozen decisions

### D1 — Project identity

- Core keeps `project_key text`; it is **opaque**, stable and never parsed by Core.
- PluraDash sets `project_key = pluradash.workspace_repos.id::text`.
- `workspace_repos.id` is the assignment identity, not the numeric GitHub `repoId` used by older endpoints. New routes name the input `workspaceRepoId` to avoid ambiguity.
- PluraDash validates `workspace_repos.id = project_key`, `workspace_repos.workspace_id = tenant_id`, and the caller's authority on every link, resolve and deploy.
- No `public.projects` table is introduced in B1–B4. A later Core project registry may add a FK through a backfill migration.

### D2 — Edge-DB cardinality

- A PluraDash Edge-DB is an **exclusive resource**: at most one non-detached `project_bindings` row per `(provider_key, tenant_id, provider_resource_id)` across all projects and handles.
- This is enforced by a partial unique index, not only by application code.
- Multiple repositories may exist in one workspace, but only one can use that workspace's current Edge-DB. Other apps do not silently receive its content.
- Detaching frees the exclusive slot and is **terminal for that row**: detached rows are immutable historical records and can never be resurrected by verification or provider sync. Rebinding creates a fresh row with a fresh `binding_id` and requires explicit verification. Multi-project sharing is explicitly out of scope.

### D3 — Names and ownership

- New Core hook targets: **`bindings.providers`** and **`bindings.deployTargets`** (API, `transform`, build-time only).
- PluraDash binding provider: **`pluradash.cf_d1`**.
- PluraDash deploy-target provider: **`pluradash.github_app`**.
- No `core.octokit_git`; Core may register `core.*` only for implementations it actually owns.
- BIPS `wrangler_intents`, `deployment_path`, `.bindings-ledger.json` and `bindings:provision/check` remain unchanged.

### D4 — Deploy compilation point

- Compilation is **opt-in per project deploy target**.
- For opted-in repositories, protected paths are rejected during save/push and artifacts are compiled into the **dev commit before CI starts**.
- The production deploy re-resolves and compares the compilation receipt, then merges the exact commit that passed the existing build gate. It never compiles a different tree after that gate.
- Only explicitly opted-in targets use the compiler. An opted-in target with a missing/invalid manifest fails closed; a manifest found on a non-opted-in target also fails rather than being silently ignored. Repositories with neither an opt-in nor a manifest keep the current push/merge behavior byte-for-byte.

### D5 — Health and recovery

- GET endpoints are side-effect-free and perform no live provider calls.
- `checkHealth()` is a pure probe with an abort signal and timeout.
- Recovery is a separate explicit operator action, audited and bounded per resource. Platform token validity alone never marks an Edge-DB ready.

### D6 — Existing Edge-DBs

- Creating an Edge-DB does **not** invent an `APP_DB` project binding.
- Existing Edge-DBs remain unbound until an authorized operator explicitly chooses one `workspaceRepoId` and handle.
- No backfill guesses which repository should receive a workspace's content.

### D7 — Binding-write authority

- Initial binding writes require a non-legacy root console session and either:
  - super-admin (cross-tenant), or
  - active root workspace admin whose `auth.tenantId` equals the target tenant.
- Sub-tenant-scoped sessions are always denied.
- Support-only cross-tenant Edge-DB management does not automatically grant binding-write authority. A future support-grant flow can be added explicitly; it is not implied by the existing Edge-DB route gate.

---

## 2. Core ↔ Plugin responsibility split (EUPL §4)

| Layer | Owner | Responsibilities |
|---|---|---|
| Project-resource state | **Specy Core** | Provider-agnostic tables, RLS, exclusive-resource uniqueness, safe CRUD/status helpers, audit log, manifest reconciliation and compilation orchestration. |
| Provider & deploy-target registries | **Specy Core** | Annotated hook targets, generated-registry attribution, fail-closed lookup, duplicate/namespace validation, Zod config validation, health cache and safe overview DTOs. |
| Super-admin governance | **Specy Core** | Composite authorization guard, `/api/admin/bindings/*`, cached health, inventory/drift counts, verify/detach actions and German `/admin/bindings` UI. |
| Vendor resource implementation | **Plugins** | External provisioning and verification, resource-specific config schemas, tenant/resource guards, health probes, status mapping and artifact contributions. |
| `pluradash.cf_d1` | **PluraDash** | Uses `pluradash.edge_databases`, existing D1 REST services and `SS_PLURADASH_D1_API_TOKEN`; resolves D1 IDs in memory; maps Edge-DB lifecycle to Core binding status. |
| `pluradash.github_app` | **PluraDash** | Validates `workspace_repos` targets, supplies trusted baseline metadata, integrates generated files into the existing R2/Git merge engine and preserves the current build/deploy gates. |
| Worker infrastructure intents | **Existing BIPS (unchanged)** | Specy Worker's own queues, KV, Secrets Store links, vars and other per-environment infrastructure. |

**Strict boundary for the new Core modules** (`api/lib/binding*.ts`, `api/lib/deployTarget*.ts`, `api/routes/adminBindings.ts`):

- Zero Cloudflare/D1/GitHub API calls or vendor SDK imports.
- Zero `pluradash.*` table references and zero hardcoded `pluradash.*` provider keys.
- No Core FK to `pluradash.edge_databases` or `pluradash.workspace_repos`.
- PluraDash references Core only through the documented hook contracts, the versioned plugin-facing `bindingService.ts` API and the restricted Core-owned SQL RPC contracts.
- Plugin-owned SQL may define triggers on **its own** `pluradash.*` tables, but those triggers may call only documented **Core-owned SQL RPC contracts**. Plugin SQL must not issue direct DML against `public.project_bindings`, `public.project_binding_audit_log` or other Core tables, and must not add DDL to `public.*`. Core-row backfills run through the versioned Worker service, not migration DML.
- Every new target follows the registry discipline: annotated constant, real dispatch site, `npm run hooks:sync`, `specs/agents/plugin-hooks.md`, and predev/prebuild lint.

---

## 3. Revised Core Postgres schema

Planned Core migration: `migrations/202612260001_project_resource_bindings.sql` (idempotent; register above `202610120001_repair_catalogue_product_aggregate_rpcs.sql`).

### 3.1 `public.project_bindings`

```sql
CREATE TABLE IF NOT EXISTS public.project_bindings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  project_key         text NOT NULL
                        CHECK (char_length(project_key) BETWEEN 1 AND 128),
  handle              text NOT NULL
                        CHECK (handle ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  kind                text NOT NULL
                        CHECK (kind IN ('sql','kv','blob','secret','http_service','domain')),
  provider_key        text NOT NULL,
  -- Canonical opaque external resource identity. Never a secret value.
  provider_resource_id text NULL
                        CHECK (provider_resource_id IS NULL OR char_length(provider_resource_id) BETWEEN 1 AND 256),
  -- Declared by the registered provider, never chosen by the caller.
  resource_sharing    text NOT NULL DEFAULT 'shared'
                        CHECK (resource_sharing IN ('shared','exclusive')),
  -- Fences stale provider completions. Never part of the artifact revision.
  provider_evidence_generation bigint NOT NULL DEFAULT 0,
  -- Additional provider-validated, non-secret options only.
  config_json         jsonb NOT NULL DEFAULT '{}'::jsonb
                        CHECK (jsonb_typeof(config_json) = 'object'),
  -- Optional opaque reference to a provider/secret-store entry, never its value.
  secret_ref          text NULL,
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','ready','degraded','auth_error','detached','error')),
  status_message      text NULL,
  last_checked_at     timestamptz NULL,  -- any completed verification attempt
  last_verified_at    timestamptz NULL,  -- successful verification only
  created_by          uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (resource_sharing <> 'exclusive' OR provider_resource_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS ix_project_bindings_tenant
  ON public.project_bindings (tenant_id, project_key);
CREATE INDEX IF NOT EXISTS ix_project_bindings_provider
  ON public.project_bindings (provider_key, status);
CREATE INDEX IF NOT EXISTS ix_project_bindings_resource
  ON public.project_bindings (provider_key, tenant_id, provider_resource_id);

-- A handle is unique only while live. Detached rows remain immutable history,
-- so linking the same handle to another resource creates a fresh binding_id.
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_bindings_active_handle
  ON public.project_bindings (tenant_id, project_key, handle)
  WHERE status <> 'detached';

-- D2: one live project binding per exclusive external resource per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_bindings_exclusive_resource
  ON public.project_bindings (provider_key, tenant_id, provider_resource_id)
  WHERE provider_resource_id IS NOT NULL
    AND resource_sharing = 'exclusive'
    AND status <> 'detached';
```

For the initial PluraDash provider:

```text
provider_key         = 'pluradash.cf_d1'
provider_resource_id = '<pluradash.edge_databases.id>'
resource_sharing     = 'exclusive'
config_json          = {}
secret_ref           = NULL
```

`provider_resource_id` is supplied by the owning provider at write time, validated against its `resourceIdSchema`, and stored as the canonical opaque identity; Core never parses it. `resource_sharing` comes from the registered provider contract, not the caller. `config_json` is for additional options only, avoiding duplicate Edge-DB pointers.

There is deliberately **no unconditional handle UNIQUE constraint** and no `ON CONFLICT … DO UPDATE` reactivation path. A live handle collision returns 409. Once detached, a row is append-only history: provider sync, verification and rebinding must never update it back to a live status. A new link to the same handle inserts a new row, preserving a clean audit trail per external resource. `provider_evidence_generation` fences stale asynchronous completions and is never included in deploy artifact revisions.

### 3.2 `public.project_deploy_targets`

```sql
CREATE TABLE IF NOT EXISTS public.project_deploy_targets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  project_key       text NOT NULL
                      CHECK (char_length(project_key) BETWEEN 1 AND 128),
  deploy_target_key text NOT NULL, -- e.g. a plugin-namespaced target key
  target_config     jsonb NOT NULL DEFAULT '{}'::jsonb
                      CHECK (jsonb_typeof(target_config) = 'object'),
  is_default        boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','ready','error','disabled')),
  last_deployed_at  timestamptz NULL, -- write-after-confirm only
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_key, deploy_target_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_project_deploy_targets_default
  ON public.project_deploy_targets (tenant_id, project_key)
  WHERE is_default = true;
CREATE INDEX IF NOT EXISTS ix_project_deploy_targets_tenant
  ON public.project_deploy_targets (tenant_id, project_key, status);
```

`target_config` may contain a **non-secret, validated trusted baseline and its hash** for opted-in compilation. It must not contain tokens, private keys, `.env` content or credentialed URLs. Existing PluraDash `repo_deployments` and `sync_logs` remain the build/deploy evidence; this table is desired target state plus the last confirmed success timestamp, not a replacement deploy history.

### 3.3 `public.binding_provider_health`

```sql
CREATE TABLE IF NOT EXISTS public.binding_provider_health (
  provider_key text PRIMARY KEY,
  status       text NOT NULL
                 CHECK (status IN ('unknown','active','unconfigured','auth_error','degraded')),
  summary      text NOT NULL DEFAULT '',       -- safe German operator copy
  details      jsonb NOT NULL DEFAULT '{}'::jsonb
                 CHECK (jsonb_typeof(details) = 'object'), -- flat safe string map
  checked_at   timestamptz NOT NULL,
  checked_by   uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);
```

Display name, plugin ID, supported kinds and ownership come from the live runtime registry, not duplicated here. Missing cache means `unknown` / “Nicht geprüft”. Uninstalled providers remain visible as drift instead of being silently pruned.

### 3.4 `public.project_binding_audit_log`

```sql
CREATE TABLE IF NOT EXISTS public.project_binding_audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  binding_id    uuid NULL REFERENCES public.project_bindings(id) ON DELETE SET NULL,
  project_key   text NOT NULL,
  handle        text NOT NULL,
  provider_key  text NOT NULL,
  action        text NOT NULL,
  actor_kind    text NOT NULL CHECK (actor_kind IN ('user','system')),
  actor_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  from_status   text NULL,
  to_status     text NULL,
  reason        text NOT NULL, -- screened, bounded, never raw provider responses
  evidence_generation bigint NULL, -- provider operation that caused the transition
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_project_binding_audit_binding
  ON public.project_binding_audit_log (binding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_project_binding_audit_tenant
  ON public.project_binding_audit_log (tenant_id, created_at DESC);
```

Verify, detach, link, recovery and lifecycle-driven status changes write audit entries. No `config_json`, `target_config`, secret values or raw Cloudflare/GitHub responses are stored.

### 3.5 Core-owned SQL state-transition contracts

Core migration `202612260001` also owns the SQL state machine used by both `bindingService.ts` and plugin-side triggers. PluraDash never writes Core tables or audit rows directly.

```sql
public.sync_project_binding_provider_status(
  p_provider_key text,
  p_tenant_id uuid,
  p_resource_id text,
  p_mode text, -- 'provider_sync' | 'explicit_verify'
  p_status text,
  p_reason text,
  p_generation bigint,
  p_checked_at timestamptz,
  p_verified_at timestamptz DEFAULT NULL
) RETURNS text -- 'updated' | 'unchanged' | 'stale' | 'conflict'

public.detach_project_bindings_by_provider(
  p_provider_key text,
  p_reason text
) RETURNS integer -- number of newly detached live rows
```

Common security and transition rules:

- Both functions are `SECURITY DEFINER` with a fixed `search_path`; EXECUTE is revoked from `anon`, `authenticated` and `public`, and granted only to `service_role`. For `sync_project_binding_provider_status()`, `p_mode` is allowlisted to `provider_sync`/`explicit_verify`; any other mode is rejected. Plugin tables are already service-role-write-only, so their triggers cannot become a public invocation path.
- `sync_project_binding_provider_status()` updates only exact `(provider_key, tenant_id, provider_resource_id)` matches with **`status <> 'detached'`**. Every non-teardown write includes that predicate; `detached` is terminal and can never transition back to any live status.
- **`provider_sync` mode (triggers/queues/background work):** lower generations are stale no-ops. Identical retries of the same generation/status return `unchanged` without rewriting timestamps or duplicating audit rows. A newer generation may supersede a live row's status. Within one generation, only the documented forward path is allowed: `pending → degraded|auth_error|ready`, `degraded → auth_error|ready`, `auth_error → degraded|ready`, and any live status `→ detached`. Any other same-generation change returns `conflict`; in particular, background work cannot make `ready` flap back to a non-detached status within the same operation. `provider_evidence_generation` and the audit row record the winning generation.
- **`explicit_verify` mode (POST /:bindingId/verify):** detached rows are rejected, and this mode cannot be used for teardown (the dedicated detach contract owns that transition). A result with `p_generation < provider_evidence_generation` is a stale no-op. At `p_generation >= provider_evidence_generation`, an accepted probe **always** updates `last_checked_at`, updates `last_verified_at` when the result is `ready`, writes a `verify` audit row, and stores the generation. Unlike background sync, explicit observation may transition any live status to any other live status—including `ready → degraded|auth_error|error` on detected drift and `error → ready` on recovery. Provider-sync deduplication and its forward-only map do not apply. Every admin click obtains a fresh verification ticket, so a healthy repeat check still updates timestamps and audit instead of returning `unchanged`.
- For both modes, `last_checked_at` is written only from `p_checked_at`; `last_verified_at` is written only for a successful `ready` result with non-null `p_verified_at`. Reasons are non-empty, bounded and screened; audit insert and status update commit atomically.
- Teardown may transition any live row to `detached` regardless of the incoming operation generation and advances the row's generation fence so in-flight completions become stale. An already detached row is a no-op. Core-initiated detach likewise increments the fence and always wins over in-flight provider work. `detach_project_bindings_by_provider()` uses the exact provider key for uninstall cleanup and writes the same Core-owned audit entries—no plugin-supplied SQL filter or direct Core DML.
- Core create/verify/detach operations use the same Core-owned transition/audit implementation. Plugin migration 040 and PluraDash Worker services call these RPCs rather than duplicating Core status or audit logic.

### 3.6 RLS and maintenance

- Enable RLS on all four tables **without policies**. Browsers and direct PostgREST clients receive no rows and cannot mutate them.
- All access flows through Core/PluraDash server routes using the service-role client with explicit actor, tenant and provider checks, or through the restricted RPC contracts above.
- Add idempotent `updated_at` triggers for `project_bindings` and `project_deploy_targets` using the existing `public.set_current_timestamp_updated_at()` pattern.
- Tenant binding rows are runtime tenant data, **not** `deployment_state` components. Do not add BIPS ledger rows or new deployment-state taxonomy entries for them.

---

## 4. Core registries and plugin contracts

### 4.1 Collector rules

`api/lib/bindingHooks.ts` and `api/lib/deployTargetHooks.ts` define annotated constants and collectors over `getRegisteredApiPluginHooks()`.

The generated registry stamps `pluginId`; collectors must not trust a self-declared owner. Validation is fail-closed:

- Plugin contributions require `providerKey`/`targetKey` to start with `<pluginId>.`.
- Core contributions require `pluginId = 'core'` and a `core.`-prefixed key.
- Duplicate keys, unsupported kinds, malformed schemas and owner mismatches produce a registry error; writes and compilation fail. The overview may degrade with an error banner but must not silently treat an invalid provider as registered.
- Unknown provider/target keys fail write, verify and compile operations.
- Both targets remain **build-time only**. Their TypeScript/Zod contracts are not runtime-tier JSON Schemas and must not be exposed through the runtime manifest.

### 4.2 `BindingProvider` (revised)

```ts
export type BindingKind = 'sql' | 'kv' | 'blob' | 'secret' | 'http_service' | 'domain';
export type BindingStatus = 'pending' | 'ready' | 'degraded' | 'auth_error' | 'detached' | 'error';

export interface ProviderCallContext {
  env: Env;
  signal: AbortSignal;
  actor: BindingActorContext;
}

export interface DeployResolveContext extends ProviderCallContext {
  tenantId: string;
  projectKey: string;
  target: ProjectDeployTargetRow;
}

/** A real row or a prospective pre-insert row; no fabricated id/status/timestamps. */
export interface BindingVerificationTarget {
  tenantId: string;
  projectKey: string;
  handle: string;
  kind: BindingKind;
  providerKey: string;
  providerResourceId: string | null;
  config: Record<string, unknown>;
}

export interface BindingProvider<TConfig = Record<string, unknown>> {
  providerKey: string;
  displayName: string;
  supportedKinds: BindingKind[];
  configSchema: ZodType<TConfig>; // strict allowlist

  // Optional external identity contract. PluraDash requires a UUID and exclusive use.
  resourceIdSchema?: ZodType<string>;
  resourceSharing?: 'shared' | 'exclusive'; // default: shared

  // Pure probe. No status recovery or other mutation. Must honor ctx.signal.
  checkHealth(ctx: ProviderCallContext): Promise<ProviderHealth>;

  // Safe batch projection for list/overview, keyed by binding id. No vendor calls.
  describeBindings(
    ctx: ProviderCallContext,
    rows: ProjectBindingRow[],
  ): Promise<Record<string, BindingDescription>>;

  // Optional safe internal-DB inventory aggregate; never a vendor call.
  getInventorySummary?(
    ctx: ProviderCallContext,
  ): Promise<{ unboundResources: number; degradedResources?: number }>;

  // Allocates a fresh operation ticket without changing ready evidence/status.
  // PluraDash increments sync_generation only; it does not clear ready_generation,
  // demote the row or call provider_sync. Older async completions become stale.
  beginVerification(
    ctx: ProviderCallContext,
    target: BindingVerificationTarget,
  ): Promise<{ generation: number }>;

  // Pure external probe: no generation allocation, ready invalidation, demotion,
  // edge-row mutation or background status write. Returns observed status/revision.
  verifyBinding(
    ctx: ProviderCallContext,
    target: BindingVerificationTarget,
  ): Promise<BindingVerification>;

  // Optional explicit, bounded recovery after a successful platform probe.
  recover?(ctx: ProviderCallContext): Promise<ProviderRecoverySummary>;

  // Non-secret deploy-time resolution. Revalidates config and tenant/resource ownership.
  resolveForDeploy(
    ctx: DeployResolveContext,
    row: ProjectBindingRow,
  ): Promise<ResolvedBinding>;

  // Optional sensitive channel, kept separate from ResolvedBinding and artifacts.
  resolveSecretsForDeploy?(
    ctx: DeployResolveContext,
    row: ProjectBindingRow,
  ): Promise<Record<string, string>>;

  // Required only when compilation is requested; absent means fail closed.
  compileArtifacts?(
    resolved: ResolvedBinding,
    target: DeployTargetContext,
  ): Promise<CompiledBindingArtifacts>;
}
```

`pluginId` and ownership are stamped by the Core collector, not accepted from the provider object. Core also overwrites the identity fields in returned health DTOs and screens `summary`/`details`. `ProviderHealth` contains `providerKey`, `displayName`, `pluginId`, `ownership: 'core' | 'plugin'`, `supportedKinds`, `status` (`unknown | active | unconfigured | auth_error | degraded`), safe German `summary`, optional flat safe `details`, and `checkedAt`—**no runtime-tier badge**.

`ResolvedBinding` contains only non-secret data: `handle`, `kind`, `providerKey`, `providerResourceId`, validated `config`, a provider-defined non-secret `revision`, and `resolvedAt`. It must not contain API tokens, private keys, passwords or credentialed connection strings. `BindingVerification` returns only the observed safe status and stable artifact `revision`; Core pairs that observation with the separate ticket from `beginVerification()` as `evidenceGeneration`. The pure probe never allocates or invents a generation.

**Revision stability is a hard contract.** `revision` contains only artifact-affecting identity/configuration: provider contract version, resource ID, external D1 ID, schema version, relevant non-secret config and target baseline hash. It must **never** contain `last_synced_at`, `last_reconciled_at`, `updated_at`, `last_checked_at`, `last_verified_at`, `sync_generation`, `ready_generation` or `provider_evidence_generation`. Generations fence status writes only; they do not invalidate artifacts. A routine CMS publish therefore cannot cause `409 stale-bindings` when the deploy-relevant configuration is unchanged. Routine incremental syncs on an already-ready row do not demote it or block deploys. Lifecycle/schema-migration/initial-backfill/recovery invalidation can intentionally make a row non-ready and require a retry; that is an availability delay, not artifact-revision drift.

`CompiledBindingArtifacts` contains only:

- `generatedFiles?: Record<string, string>` (normalized UTF-8 paths/content),
- `wranglerPatch?: Record<string, unknown>` (non-secret structured patch),
- `ciEnvVars?: Record<string, string>` (non-secret build vars).

The draft's `runtimeSecrets` return channel and speculative `capnpPatch` are removed. Secrets go directly from `resolveSecretsForDeploy()` to the target's optional `syncSecrets()` inside the compiler; they never appear in `ResolvedBinding`, generated files, receipts, logs or Core tables. A target without `syncSecrets()` cannot accept a provider that returns secrets.

### 4.3 `DeployTargetProvider` (revised)

```ts
export interface DeployTargetProvider {
  targetKey: string; // namespaced, e.g. 'pluradash.github_app'
  displayName: string;
  targetConfigSchema: ZodType<Record<string, unknown>>;
  supportedBindingProviders?: string[]; // omitted = all registered providers

  // Safe batch target labels, keyed by target id; no vendor calls during overview rendering.
  describeTargets(
    ctx: ProviderCallContext,
    rows: ProjectDeployTargetRow[],
  ): Promise<Record<string, DeployTargetDescription>>;

  // Optional batch project labels for /list, keyed by `${tenantId}:${projectKey}`.
  // PluraDash resolves these from workspace_repos in one query; Core falls back
  // to the opaque project_key when no provider can supply a label.
  describeProjects?(
    ctx: ProviderCallContext,
    refs: Array<{ tenantId: string; projectKey: string }>,
  ): Promise<Record<string, { projectLabel: string }>>; // key: `${tenantId}:${projectKey}`

  // Optional out-of-band secret delivery. Values are never written to Git or logs.
  syncSecrets?(
    ctx: DeployExecuteContext,
    target: ProjectDeployTargetRow,
    secrets: Record<string, string>,
  ): Promise<void>;

  // Executes against an abstract source tree, not an assumed ZIP/tarball format.
  execute?(
    ctx: DeployExecuteContext,
    input: {
      target: ProjectDeployTargetRow;
      source: DeploySourceTree;
      generatedFiles: Record<string, string>;
      ciEnvVars: Record<string, string>;
      compilationReceipt: CompilationReceipt;
    },
  ): Promise<{ deploymentId: string; commitSha?: string; previewUrl?: string }>;
}
```

`DeploySourceTree` exposes normalized relative paths, bytes and Git modes through an adapter. PluraDash adapts its existing R2/Git merge structures; Core does not require ZIP input. `execute()` is optional until a real caller exists—registering a metadata-only target must not imply deploy capability. `GET /deploy-targets` groups rows by target provider and calls `describeTargets()` once per provider. `GET /list` uses matching target rows plus optional batched `describeProjects()` calls to add `projectLabel`, falling back to `project_key`; for refs without a target row, Core may call each registered target provider's optional `describeProjects()` once with the distinct tenant/project refs, and providers return only exact tenant/project matches. Results are keyed by **`${tenantId}:${projectKey}`**, never `projectKey` alone, so identical slug-based keys in different tenants cannot collide. It does not issue per-row label queries.

### 4.4 Plugin-facing Core service

`api/lib/bindingService.ts` is a **documented, versioned plugin contract**, not an unstable internal import. Its contexts distinguish user calls from scoped system lifecycle calls:

- `createProjectBinding(ctx, input)` — insert-only creation with no detached-row upsert/reactivation. It validates actor/tenant, registered provider, kind, resource ID/sharing, strict config and sensitive patterns; validates the provider-supplied `provider_resource_id` and derives `resource_sharing` from the provider contract. It prechecks live conflicts and builds a **`BindingVerificationTarget` directly from the prospective input**—no fabricated `id`, `status` or timestamps. For synchronous providers such as D1 it calls `beginVerification(target)` for a fresh fence, then the pure `verifyBinding(target)` probe **before inserting**. Only a successful `ready` result is inserted with its ticket generation, stable revision and `verify` audit; partial unique indexes arbitrate races. An identical live retry (same tenant/project/handle/provider/resource/config) may return the existing row; any different live handle/resource/config collision returns 409 and never overwrites it. Detached history does not block a fresh insert.
- `updateProjectBindingStatus(ctx, filter, patch)` — calls the Core-owned RPC in **`provider_sync` mode** with explicit tenant + provider + resource scope, generation and a reason. Every provider-originated write excludes detached rows; system callers are restricted to their own `providerKey` and cannot perform broad cross-tenant updates.
- `verifyProjectBinding(ctx, bindingId)` — rejects detached rows before allocating any ticket. Otherwise it maps the persisted row to `BindingVerificationTarget`, calls `beginVerification(target)` and then the pure `verifyBinding(target)` probe with timeout/abort, and persists the observation through the Core RPC in **`explicit_verify` mode**. The probe itself never increments generations, clears ready evidence, demotes the row or writes background status; only the explicit result path updates check/verify timestamps and the `verify` audit.
- `detachProjectBinding(ctx, bindingId, reason)` — terminally marks a live row `detached` without deleting the external resource, frees both partial unique slots and audits. It does not pretend the external resource was deleted; subsequent verify/sync calls cannot resurrect the row.
- `reconcileProjectDeployTarget(ctx, input)` — validates actor, target provider, `target_config` and baseline scrub, then creates/updates desired target state through Core's service (including transactional default-target handling). PluraDash repo backfill/lifecycle uses this service rather than plugin SQL DML.
- `reconcileManifestIntents(ctx, tenantId, projectKey, manifest)` — validates the versioned manifest and returns exact drift (`missingHandles`, `orphanedHandles`, `providerOrKindMismatch`, `notReady`, `invalidProviders`, `ready`).
- `compileProjectBindings(ctx, tenantId, projectKey, target)` — resolves only eligible rows, invokes artifact compilation, screens and deterministically merges artifacts, routes any secrets directly to `syncSecrets()`, and returns a non-secret compilation receipt.

User writes require D7 authority. System calls are allowed only for explicit plugin-owned lifecycle synchronization with tenant/provider/resource scope, a generation and an audit reason. There is no generic `upsertProjectBinding()` and no `ON CONFLICT … DO UPDATE` path that can overwrite a live handle or mix two resources' audit histories under one `binding_id`.

---

## 5. Manifest and compilation contract

### 5.1 `specy.bindings.json` (new, versioned)

```json
{
  "version": 1,
  "bindings": {
    "APP_DB": {
      "kind": "sql",
      "providerKey": "pluradash.cf_d1"
    }
  }
}
```

Rules:

- The authenticated deploy target supplies `tenantId` and `projectKey`; manifest tenant/project fields are not trusted and are rejected if present.
- Postgres is authoritative for resource identity and resolution. The manifest declares required handles and expected kind/provider only; it cannot select another tenant's resource or provider configuration.
- Unknown manifest versions, malformed handles, sensitive keys/values and oversized files fail closed.
- An opted-in target requires a valid manifest. A manifest on a non-opted-in target fails with actionable guidance instead of being ignored; only repositories with neither opt-in nor manifest use the legacy flow.
- Missing handles, unknown providers, kind/provider mismatches, non-ready rows and orphaned ready rows all block compilation. Removing a binding requires an explicit detach/manifest change, not silent omission.

### 5.2 Compilation eligibility and determinism

Compilation revalidates every row instead of trusting cached `ready` status:

1. Registered provider and target exist; target supports the provider.
2. Row kind is supported and status is `ready`; detached/pending/degraded/auth_error/error rows block.
3. Strict config and resource ID still validate.
4. Provider re-checks external resource existence, status and `externalResource.tenant_id === row.tenant_id`.
5. `resolveForDeploy()` returns a non-secret revision; optional secrets use the separate channel.
6. Generated paths are relative, normalized, unique and size-bounded; `..`, absolute paths, protected duplicates and secret canaries fail.
7. Patches are screened recursively and merged into the **target-owned trusted baseline**. `d1_databases` entries merge by `binding` handle; duplicate handles across providers abort rather than concatenate blindly.
8. Output is deterministic (sorted handles/files, stable serialization). A receipt records target baseline hash, provider contract versions, handle/kind/provider, resolved revision hash and artifact hashes—never raw config or secrets.

### 5.3 Integration with the existing PluraDash deploy flow

For an **opted-in** target:

1. **Baseline capture and scrub.** At opt-in, a super-admin captures/approves the current wrangler baseline and stores its canonical form + SHA-256 in `target_config`. The scrubber rejects credentialed URLs, PEM/private keys, sensitive `vars`, `.env` content and, for the initial target, `secrets_store_secrets`. It also rejects unmanaged compiler-owned resources: `d1_databases` must be absent or empty, and every other target-declared managed binding array must be empty. Compiled bindings are the sole source for those entries, so a baseline cannot smuggle an arbitrary database or credential alongside them. Later baseline changes require a new explicit opt-in/review and the same scrub.
2. **Compiler-owned path set.** The target declares `compilerOwnedPaths`: the compiled `wrangler.jsonc`, `.specy/generated/**` and the compilation receipt. `saveChanges()` / `pushDev()` reject user changes to those paths, `.github/workflows/*`, `.dev.vars` and `.env*`. `specy.bindings.json` is accepted only through manifest validation. Compiler outputs need not be materialized in the user's R2 working tree; if cached there, they are read-only metadata, not user files.
3. **Separate user-tree and compiler-tree merging.** The session manifest records user files separately from the last valid compilation receipt/output hashes. The 3-way user diff excludes `compilerOwnedPaths`, so a session whose base predates generated files—or whose working tree omits them—does not interpret that absence as a user deletion. Before merging, PluraDash compares the session base, working tree and live head hashes for those paths against the valid receipt chain known to the session/target. Any unexplained user/live-head modification returns `409 compiler-path-modified`; expected absence, an older valid compiler output, or a newer valid compiler output from another session is not a user edit and is deterministically replaced during compilation.
4. **Fresh deterministic compilation.** Before the dev commit, Core reconciles the manifest and compiles current bindings. PluraDash runs the 3-way merge only for user paths, then replaces every compiler-owned path with the fresh deterministic output and commits once through the existing Git Data API flow. CI builds that exact commit; stale compiler output is never preserved as a user edit.
5. The generated compilation receipt is committed with the tree and referenced by the session/target metadata, not mistaken for a user-authored source file.
6. Before production merge, PluraDash re-resolves current bindings and compares the expected **stable artifact revision** and receipt with the dev commit's receipt. Only artifact-affecting binding/resource/baseline drift returns `409 stale-bindings`; routine content syncs and evidence-generation advances do not. Routine incremental syncs on an already-ready row leave it ready and do not block compilation. If compilation coincides with lifecycle/schema-migration/initial-backfill/recovery invalidation or an actual sync failure, it may retry after fresh ready evidence is recorded, but the receipt itself remains valid. For opted-in targets, a missing `builtCommitSha` is not accepted—the legacy gate's compatibility allowance for old rows does not apply.
7. Only after the existing green-build, exact-SHA and merge checks pass does PluraDash merge that exact commit and update `last_deployed_at` (write-after-confirm).

If secret sync is ever used, it must complete before the commit that triggers CI; failure aborts before Git mutation. A later Git failure can leave an unused repo-scoped secret, so the target must make secret writes idempotent and auditable. The initial D1 provider returns no secrets, so real Actions-secret synchronization is not a B4 prerequisite.

---

## 6. Super-admin API and UI

### 6.1 Composite authorization guard

Every `/api/admin/bindings/*` route uses one dedicated guard:

```ts
const auth = await requireAnyJwtRole(c, ['super-admin']);
if (auth instanceof Response) return auth;
if (auth.legacyClaims || !auth.audiences.includes('specy-console')) {
  return c.json({ error: 'Konsole-Sitzung erforderlich.' }, 403);
}
if (auth.subTenantId !== null) {
  return c.json({ error: 'Root-Sitzung erforderlich.' }, 403);
}
```

This is intentionally stricter than copying older super-admin routes. Missing/invalid authentication remains 401; authenticated callers failing role, audience or root scope receive 403. The React route is only a convenience gate.

### 6.2 Routes (`api/routes/adminBindings.ts`, mounted at `/api/admin/bindings`)

| Method & route | Behavior |
|---|---|
| `GET /overview` | Returns registered binding providers and deploy-target providers, **cached** health, registry errors, and counts (`total`, `pending`, `ready`, `degraded`, `auth_error`, `detached`, `error`). `total` equals the sum of all six status counts. `unregisteredProvider` and optional `unboundResources` are separate drift/inventory metrics, not additional status buckets. No external calls or mutations. |
| `POST /providers/:providerKey/check` | Validates the registered key, runs `checkHealth()` with abort + 5 s timeout, writes the safe health cache and returns it. No recovery. |
| `POST /providers/:providerKey/recover` | Explicit audited recovery. Runs the platform probe, then the provider's optional bounded `recover()` only if healthy. Returns per-resource safe results; timeout/failure never marks resources ready. |
| `GET /list` | Paginated (default 50, max 100), allowlisted filters for tenant/provider/kind/status and escaped search. Returns safe DTOs enriched by batched `describeBindings()` calls without vendor calls. It also batch-loads matching deploy targets and calls `describeTargets()` / optional `describeProjects()` once per provider to add `projectLabel` (owner/repo where available), falling back to opaque `project_key`. Unknown providers get effective `status: 'error'` and `statusMessage: 'Anbieter nicht registriert'` in the response only; GET does not rewrite the row. |
| `POST /:bindingId/verify` | Rejects detached rows, allocates a fresh verification ticket without changing ready evidence, then runs the pure external probe and records it through the Core RPC in `explicit_verify` mode. Every accepted click updates `last_checked_at` and writes a `verify` audit; successful probes update `last_verified_at`. Live drift may transition `ready → degraded|auth_error|error`, and recovery may return to `ready`; results older than the current generation are stale no-ops. Unknown providers fail closed. |
| `POST /:bindingId/detach` | Requires a bounded reason; terminally marks a live row `detached`, frees handle/resource cardinality and audits. Rebinding creates a fresh row. Does not delete or modify the external resource or already deployed apps. |
| `GET /deploy-targets` | Lists target rows and registered target-provider availability with safe descriptions from one batched `describeTargets()` call per provider. Missing providers are flagged, not hidden. |

Responses never include raw `config_json`, `target_config`, `secret_ref` values, platform tokens, private keys, credentialed URLs or raw vendor errors. A safe DTO may include `hasSecretRef: boolean`, but never the opaque reference itself. `externalIdPreview` is masked for overview minimization; a D1 database ID itself is a non-secret identifier and may appear in generated wrangler config when required by Cloudflare.

### 6.3 German UI

Planned Core files:

- `src/pages/VerwaltungBindings.tsx`
- `src/services/adminBindingsService.ts`
- lazy route and super-admin card changes in `src/App.tsx` and `src/pages/Verwaltung.tsx`.

Three sections under **Verwaltung → Bindings**:

1. **Anbieterstatus** — one card per registered binding/deploy-target provider. Shows Core/Plugin badge, plugin ID, capability badges, cached status (*Aktiv / Nicht konfiguriert / Authentifizierungsfehler / Eingeschränkt / Nicht geprüft*), safe account/secret-binding reference, *Verbindung prüfen* and, where supported, *Zugriff wiederherstellen*.
2. **Projekt-Bindings** — filterable table: Workspace, Projekt (batched `projectLabel`, falling back to `project_key`), Handle, Typ, Anbieter, safe resource label, status, last successful verification and actions (*Prüfen*, *Trennen*). A warning banner identifies rows whose provider is no longer installed. Detach confirmation explains that existing apps and the external resource remain unchanged and that rebinding creates a new historical record.
3. **Deploy-Ziele** — read-only target inventory with safe repo/branch labels, target-provider availability, status and last confirmed deployment.

The UI must not display raw config, tokens, implementation notes or runtime-tier labels. New pages stay lazy to satisfy bundle-budget tests.

---

## 7. PluraDash wiring

All files in this section are **planned changes in the separate PluraDash repository**, not Core edits.

### 7.1 `pluradash.cf_d1` provider

Planned `plugins/pluradash/api/bindings/cfD1Provider.ts`, registered through `api/storageHooks.ts` and declared in `plugin.json`:

- `providerKey: 'pluradash.cf_d1'`, `supportedKinds: ['sql']`.
- `resourceIdSchema: z.string().uuid()` and `resourceSharing: 'exclusive'`.
- `configSchema: z.object({}).strict()` initially; future options require a contract-version review.
- `checkHealth()` reuses `getD1ConnectionStatus()` and the existing Secrets Store binding/account ID. Missing token/account maps to `unconfigured`, never a crash or token leak.
- `describeBindings()` performs no Cloudflare call. It uses one bounded plugin query for the supplied resource IDs, keyed by binding ID, and always asserts `edgeDb.tenant_id === row.tenant_id` for every returned row. `getInventorySummary()` likewise uses only safe internal aggregates.
- `beginVerification()` atomically increments `pluradash.edge_databases.sync_generation` and returns the ticket. It **does not** clear `ready_generation`, change `status`/`last_error`, demote the binding or call `provider_sync`; existing ready evidence remains valid while the probe runs, and older async completions become stale.
- `verifyBinding()` is a pure external probe over the typed `BindingVerificationTarget`. It checks the Edge-DB row, tenant, `cf_database_id` and external resource without allocating generations, clearing ready evidence, mutating the edge row or writing background status. It returns the observed safe status and a **stable artifact revision**, never the platform token or volatile sync timestamps.
- `resolveForDeploy()` requires an existing active resource with non-null valid `ready_generation`, null `last_error` and matching tenant, then returns only the data needed for native configuration: handle, D1 database ID/name, account ID, expected tenant ID, JWKS URL and stable artifact revision. Routine incremental operations and explicit verification tickets do not invalidate that evidence; lifecycle invalidation or an actual failure does. It does not call K10, include sync generations/timestamps in the revision, or return `SS_PLURADASH_D1_API_TOKEN`.
- `compileArtifacts()` is not implemented until B4's adapter prerequisite is satisfied.

Existing plugin D1 status/test routes and the new Core overview must call the **same** PluraDash health/recovery service, not grow independent implementations.

### 7.2 Explicit project linking

Add a PluraDash route such as `POST /api/plugin/pluradash/edge-db/bind` with `{ workspaceRepoId, handle }`:

1. Authorize under D7 and the existing root-scope rules.
2. Load `workspace_repos` by UUID and assert `workspace_id = auth.tenantId` (unless super-admin with an explicit target tenant).
3. Load the Edge-DB and assert the same tenant and an active external resource.
4. Call **`createProjectBinding()`**, not an upsert. Core builds a `BindingVerificationTarget` directly from the prospective input (no placeholder row fields), prechecks live conflicts, calls `beginVerification(target)` for a fresh fence and then the pure `verifyBinding(target)` probe **before any INSERT**. Only a successful `ready` observation with the ticket `evidenceGeneration` and stable artifact `revision` may be inserted, with verification timestamps and a `verify` audit entry.
5. **Failed initial verification persists nothing.** Auth/error/degraded results return an actionable 409/503 and create no binding row, so they hold neither the handle nor the exclusive-resource slot. There is no post-insert verification failure left holding a slot. Later external changes are handled by normal live-row status sync and deploy-time revalidation. Any future asynchronous `pending` creation flow needs its own expiry/reaper contract and is outside this D1 link flow.
6. Partial unique indexes arbitrate races: an identical live retry (same tenant/project/handle/provider/resource/config) may return the existing row; a different live resource or config on the same handle, or a second project claiming the Edge-DB, returns 409 without overwriting. Detached rows do not block a fresh insert and are never reused, so each resource/link attempt has a distinct `binding_id` and clean audit history.

Edge-DB creation itself creates no binding. The Edge-DB page shows unbound databases and offers the explicit link action. Existing databases are never auto-assigned during migration.

### 7.3 Status mapping, evidence generations and Core-owned synchronization

The table below describes **background `provider_sync` mapping**. Explicit verification is a separate observation path (§7.1/§7.2) and does not demote a healthy row merely because a probe is running.

| PluraDash Edge-DB state | Core binding state |
|---|---|
| `provisioning` | `pending` |
| `active` with non-null `ready_generation` and `last_error IS NULL` | `ready` (a newer operation ticket alone does not invalidate it) |
| `active` with null `ready_generation` or non-null `last_error` | `pending` / `degraded`, never automatically `ready` |
| `sync_error` | `degraded` |
| `auth_error` | `auth_error` |
| `deleting` | `degraded` until teardown completes |
| successful external deletion / registry hard delete | `detached` with safe reason |

PluraDash migration 040 adds two explicit columns to `pluradash.edge_databases` idempotently. Existing rows start at `sync_generation = 1`; `ready_generation` is backfilled to `1` only for `active` rows with non-null `last_synced_at` and null `last_error`, and remains null otherwise:

- `sync_generation bigint NOT NULL DEFAULT 0` — an **operation fence**, incremented for background operations and explicit verification tickets. It is not, by itself, a readiness invalidation.
- `ready_generation bigint NULL` — the generation of the latest accepted successful evidence. It is cleared only by lifecycle/schema invalidation or an actual failure, **not** by routine incremental starts or explicit verification tickets. Equality with `sync_generation` is not required.

Operation classes are deliberately different:

1. **Lifecycle, schema migration, initial backfill, recovery, and full reconcile from a non-ready state.** Start increments `sync_generation` to `g`, clears `ready_generation`, and calls Core in `provider_sync` mode with `pending`/`degraded`. Only a completion still at generation `g` may set `ready_generation = g`, clear `last_error` and call Core with `ready`; failure records the appropriate error status. This intentionally blocks deploy compilation while deploy-relevant schema/resource state may be changing.
2. **Routine incremental content sync on an already-ready Edge-DB** (`edge.sync.entity`, `grant`, `policy`, `schema`, purge, and a full reconcile that starts ready). Start increments `sync_generation` **only**: no ready invalidation, no Core call, no demotion and no audit row. Success records fresh sync evidence but requires no Core write when the binding remains `ready`. An actual failure clears ready evidence and calls Core in `provider_sync` mode with `degraded`/`auth_error`; the next clean completion uses a newer generation and restores `ready`. Audit rows are written for the actual failure and recovery—not a ready→degraded→ready pair for every CMS publish.
3. **Explicit verification.** `beginVerification()` allocates a fresh ticket by atomically incrementing the same `sync_generation` counter used by background starts, establishing one total operation order without clearing `ready_generation`, changing status/`last_error` or calling Core. The pure probe then runs without further mutation. Core records the result in `explicit_verify` mode, updating check/verify timestamps and `verify` audit even when the observed status is unchanged. The ticket fences older async completions; the next background operation receives a newer generation. Explicit verification does not rewrite edge status/`last_error`/`ready_generation`; the next background operation reconciles the plugin row, while the explicit Core result immediately governs binding overview and deploy eligibility.

Every asynchronous background completion captures its generation `g` and is discarded if `sync_generation` has moved on. These generations fence status only and are **excluded from `ResolvedBinding.revision` and compilation receipts**.

A PluraDash-owned background trigger/RPC on **`pluradash.edge_databases`** calls **`public.sync_project_binding_provider_status()`** in **`provider_sync` mode** with the provider key, tenant, resource ID, mapped status, reason, generation and check/verify timestamps. The explicit verification workflow calls the same Core RPC in **`explicit_verify` mode**, not through the background trigger. Neither path issues direct DML against `public.project_bindings` or `public.project_binding_audit_log`; Core owns the transition and audit insert atomically (§3.5). PluraDash migration 040 adds no DDL to `public.*`.

**Detached-row guard is mandatory:** Worker callers use live-row filters where applicable, plugin SQL triggers issue no Core UPDATE of their own, and the Core RPC independently includes **`status <> 'detached'` on every non-teardown update in both modes**. Thus a super-admin detach remains detached when the still-active Edge-DB publishes and records fresh sync evidence. If another repo has since claimed that Edge-DB, the old detached row stays unchanged and cannot be flipped to `ready` or cause a `23505` on `ux_project_bindings_exclusive_resource`. Teardown may mark a live row detached; an already detached row is an idempotent no-op.

Core-initiated detach changes only the Core binding; it does not falsify the Edge-DB's own status. Rebinding requires explicit provider verification and creates a **fresh row/binding_id**, never a detached-row reactivation.

### 7.4 Recovery after secret rotation

`recover()` is separate from `checkHealth()`:

1. Re-read the current Secrets Store value and run the platform probe.
2. Select a bounded batch of `auth_error` Edge-DBs; do not mass-update solely from token validity.
3. Start a new `sync_generation` for each attempted resource, invalidating old ready evidence, and run a direct reconcile with abort/timeout.
4. Only when that same generation completes successfully may the service set `ready_generation = sync_generation`, mark the Edge-DB active and call the Core RPC in `provider_sync` mode with `ready`. The RPC still excludes every detached binding, so successful recovery cannot resurrect an operator-detached row.
5. Return per-resource results. Failures and stale generations remain `auth_error`/`degraded`; later explicit runs or a documented scheduled recovery can retry.

GET status routes never invoke this recovery.

### 7.5 Idempotent deletion and uninstall

Every Edge-DB hard-delete path (user delete, stale cleanup, rollback where applicable) follows:

1. Mark `deleting`.
2. Delete Cloudflare D1; HTTP 404 is treated as “already absent”.
3. Call the Core-owned status/teardown RPC to mark all linked **live** Core bindings `detached` with a safe reason and atomic audit entries. Already detached historical rows remain untouched.
4. Hard-delete the Edge-DB row.

If step 3 or 4 fails, retain a retryable `deleting` row and error. A retry must not require the already-deleted cloud resource to exist again. Bindings are not marked detached before external deletion is confirmed.

The plugin downmigration calls **`public.detach_project_bindings_by_provider('pluradash.cf_d1', …)`**, then removes its own triggers/objects; it does not issue direct Core DML. It must fail with actionable guidance if live Edge-DBs still require external teardown; dropping the plugin schema must not be presented as Cloudflare deletion. Core rows and overview history remain intact and show the provider as unregistered/detached. Reinstallation never auto-marks them ready.

### 7.6 Workspace repository target lifecycle

- PluraDash may backfill `project_deploy_targets` from existing `workspace_repos` using `project_key = id::text` and `deploy_target_key = 'pluradash.github_app'`; each assignment is its own project, so one default target per project is valid. The backfill runs as a **Worker-service reconciliation through the versioned Core service**, not as plugin migration DML against Core tables.
- Repo assignment creates/reactivates the target after validation; unassignment marks it `disabled` and terminally detaches associated project bindings through the Core-owned transition path rather than leaving deployable orphans.
- `describeTargets()` and `describeProjects()` supply safe repo/branch/project labels from `workspace_repos` in one bounded query per batch; Core does not query the plugin table or issue per-row label lookups.
- Existing numeric `repoId` API behavior remains compatible; the new UUID-based `workspaceRepoId` is used only at the binding contract boundary.

---

## 8. Revised phased implementation plan

| Phase | Repo | Deliverables | Dependencies / exit criteria |
|---|---|---|---|
| **B1 — Core schema, registries & services** | Specy Core | Core migration; `bindingHooks.ts`, `deployTargetHooks.ts`, `bindingService.ts`; strict config/resource validation; health cache and audit; partial active-handle and exclusive-resource indexes; generation-fenced Core-owned status/detach RPCs; fake-provider unit tests; hook docs/sync/lint. | None. No PluraDash behavior changes. Migration order, RLS, uniqueness, detached terminality, generation fencing, redaction and fail-closed registry tests pass. |
| **B2 — Super-admin overview** | Specy Core | `adminBindings.ts`, composite guard, cached overview/list/verify/detach/deploy-target routes; `VerwaltungBindings.tsx`, service, lazy route/card; German copy and component tests. | B1. Authorization, redaction, pagination, unknown-provider drift, timeout and no-GET-side-effect tests pass. |
| **B3 — PluraDash provider & lifecycle** | PluraDash + Core contract verification | `cfD1Provider.ts`; hook registration/metadata; verify-before-insert bind route; plugin migration 040 with `sync_generation`/`ready_generation` + downmigration; trigger calls to Core-owned RPCs (no direct Core DML); bounded recovery; idempotent delete; Worker-service repo-target backfill/lifecycle; plugin-repo tests/docs. | B2 and current Edge-DB implementation. Existing Edge-DBs remain unbound until explicit selection; cross-tenant, cardinality, detached terminality, stale-generation, auth recovery, delete/retry and uninstall tests pass. |
| **B4 — Opt-in compiler & GitHub target** | PluraDash + Specy Core | Versioned `specy.bindings.json`; trusted baseline opt-in; protected paths; deterministic compiler/receipt; `pluradash.github_app`; dev-push integration and production receipt verification; fake-target secret-channel tests. | B3 **and** adapter RFC/package with tenant/JWKS/ED-5/ED-10 tests **and** trusted baseline design. Legacy repositories remain unchanged; no nonexistent `@specy/edge-runtime` import is emitted. |
| **Later — additional providers/secrets** | Respective providers | KV/blob/domain/http providers, real Actions/secret-target sync, multi-project Edge-DB sharing, formal Core project registry. | Separate plans and contract-version reviews. Not smuggled into B1–B4. |

### Indicative Core files

- Added: `migrations/202612260001_project_resource_bindings.sql`, `api/lib/bindingHooks.ts`, `api/lib/deployTargetHooks.ts`, `api/lib/bindingService.ts`, `api/routes/adminBindings.ts`, `src/pages/VerwaltungBindings.tsx`, `src/services/adminBindingsService.ts`, focused tests.
- Changed: `scripts/lib/migration-order.mjs`, `api/index.ts`, `src/App.tsx`, `src/pages/Verwaltung.tsx`, `specs/agents/plugin-hooks.md`, and at implementation time `specs/platform/README.md` plus a new `specs/platform/project-resource-bindings.md` contract.
- Generated files are regenerated, never hand-edited.

---

## 9. Compatibility and security invariants

| # | Invariant | Enforcement |
|---|---|---|
| **BD-1** | New Core binding/admin modules contain no vendor implementation or PluraDash-specific SQL/keys | Hook-only integration; scoped static grep/lint over the owning Core files. Existing Core Cloudflare secrets/BIPS code is outside this claim. |
| **BD-2** | Plaintext secrets never enter binding config, artifacts, Git trees, audit rows, logs or overview responses | Strict provider allowlists + recursive key/value screening + separate secret sink + response DTO allowlists + canary tests. Non-secret resource IDs are explicitly distinguished from credentials. |
| **BD-3** | Overview is inaccessible to tenant admins, regular users, agents and sub-tenant SSO tokens | Super-admin role + non-legacy `specy-console` + root scope on every route; lazy UI route/card is secondary. |
| **BD-4** | Cross-tenant project/resource hijacking is impossible | Repo/project/tenant validation at route and provider layers; `resolveForDeploy()` and `verifyBinding()` recheck external tenant ownership; target identity comes from authenticated context, not the tarball/manifest. |
| **BD-5** | Unknown, duplicate, uninstalled or invalid providers always fail closed | Collector validation and lookup guards block write/verify/compile; overview reports drift without mutating on GET. |
| **BD-6** | Edge-DB deletion, uninstall or later provider sync never leaves/resurrects an active binding for a removed or operator-detached resource | Idempotent delete state machine, terminal detached rows, `status <> 'detached'` in every non-teardown RPC write, Core-owned downmigration detach, 404-as-absent retry and fresh-row re-verification on reinstall. |
| **BD-7** | Deployed client apps perform zero runtime roundtrips to Specy for binding resolution | Native config/adapters are compiled at build time. This says nothing about unrelated JWKS/content APIs and must not be broadened into a false “no network ever” claim. |
| **BD-8** | Live handles and exclusive Edge-DBs cannot be overwritten or attached twice | Partial unique indexes on `(tenant_id, project_key, handle)` and `(provider_key, tenant_id, provider_resource_id)` for non-detached rows; live collisions return 409; detached history is immutable and rebinding inserts a fresh `binding_id`. |
| **BD-9** | Reads do not trigger external vendor calls, recovery or status writes | Cached overview, safe batched `describeBindings()`/internal-DB aggregates, explicit verify/recover routes with abort, timeout and audit. |
| **BD-10** | Untrusted control files cannot reach a bindings-enabled dev build, compiler outputs cannot conflict as user edits, and production cannot deploy a different tree than the green build | Protected paths + scrubbed trusted baseline + compiler-owned paths excluded from user-tree 3-way diffs + deterministic replacement + pre-CI compilation + stable-receipt comparison + existing exact-SHA build gate. Legacy repos are explicitly outside the opt-in contract. |
| **BD-11** | Project Resource Bindings do not fork or bypass BIPS | Separate schema/contracts; no changes to intent resolution, ledger, provisioning or Worker injection; no tenant rows in `deployment_state`. |
| **BD-12** | Success timestamps, statuses and artifact revisions reflect confirmed outcomes without volatile invalidation or publish-driven flicker | `last_verified_at` only after successful verification; `last_deployed_at` only after confirmed merge/deploy; strict `provider_sync` fencing plus independent `explicit_verify` observation; routine incremental syncs do not demote or audit ready rows; artifact revisions exclude sync timestamps/generations so routine publishes do not cause stale-bindings. |
| **BD-13** | Plugin SQL cannot bypass Core's status/audit state machine | Plugin triggers call only restricted Core-owned RPCs; no direct plugin DML against Core binding/audit tables; Core RPC enforces detached terminality, generation fencing and atomic audit. |

---

## 10. Test and verification plan

### 10.1 Core unit/component tests (`tests/`, `tests/ui/`)

**Authorization and redaction**

- Root tenant admin, regular user, agent, wrong-audience token, legacy token and sub-tenant-scoped JWT calling every overview route → 403; missing/invalid auth → 401; valid super-admin root console session → success.
- Nested `api_token`, `secret`, `password`, `private_key`, `authorization`, credentialed URL and PEM canaries in config/artifacts → 422/rejected.
- Overview/list/verify/detach/audit/log responses and generated files contain zero canary substrings. Raw `config_json` and `target_config` never appear.

**Registry and schema**

- Unknown provider, duplicate provider key, plugin/core namespace mismatch, unsupported kind and missing compile method → fail closed.
- Scoped static scan proves no `pluradash.*`, Cloudflare D1 or Octokit imports in the new Core owning modules.
- Migration applies twice; `tests/coreMigrations.test.mjs` passes; RLS has no direct policies; handle boundary lengths 1 and 64 pass, 0 and 65 fail.
- Two projects/handles attempting to share one exclusive resource fail; shared resources are not accidentally subjected to the exclusive index. A live handle collision with a different provider/resource returns 409 without overwriting the row.
- Detaching and then linking the same handle to another resource inserts a fresh `binding_id`; the old row remains detached with independent audit history. Identical live retries are idempotent.
- A provider `ready` write after operator detach leaves the old row detached, even with newer sync evidence; if another live row has claimed the resource, no `23505` resurrection/conflict occurs. Teardown of an already detached row is a no-op.
- Lower-generation completions are stale no-ops; identical `provider_sync` retries do not duplicate audit/timestamps; allowed background start→completion transitions share a generation, while conflicting same-generation background transitions fail. Operator detach increments the fence and wins over in-flight work. RPC EXECUTE is denied to anon/authenticated/public, and invalid modes are rejected.
- Explicit verification is tested independently: a healthy repeat click with unchanged status still updates `last_checked_at`/`last_verified_at` and writes a new `verify` audit; detected drift at the same generation may transition `ready → auth_error|degraded|error`; recovery may return to `ready`; older tickets are stale no-ops. The pure probe and ticket allocation do not clear ready evidence or demote a healthy row.
- Prospective pre-insert verification accepts `BindingVerificationTarget` without `id`, `status`, `created_at` or other fabricated row fields; persisted verification maps the real row into the same narrow type.
- Only one default deploy target per project; `last_deployed_at` changes only after confirmed success. Overview `total` equals all six status counts including `pending`.

**Manifest and compiler (fake providers/targets)**

- Missing handle, orphaned ready handle, unknown provider, kind/provider mismatch and non-ready row all abort before target execution.
- Manifest-supplied tenant/project/resource IDs cannot override authenticated target context.
- Tampered wrangler/workflow/generated paths are rejected; trusted baseline fields survive; D1 patches merge by handle and duplicate handles abort.
- Compilation is deterministic; receipt changes only when artifact-affecting resource revision, config or baseline changes; secrets never enter receipt/files/logs. Routine publish/sync timestamp and generation advances leave the receipt unchanged and do not cause `409 stale-bindings`.
- Routine incremental publishes on an already-ready Edge-DB produce no start demotion, no overview flicker, no ready→degraded→ready audit pair and no deploy block. Lifecycle/schema/recovery invalidation and actual failures still block appropriately; the next clean completion restores ready with only the real failure/recovery audit entries.
- Baseline opt-in rejects unmanaged `d1_databases`, other unmanaged managed-binding arrays, secret vars, `secrets_store_secrets`, credentialed URLs and PEM content.
- A session whose base predates compiler output, or whose user tree omits compiler-owned paths, does not produce deletions/conflicts. Unexplained user/live-head edits to those paths return `409 compiler-path-modified`; fresh compilation always replaces them deterministically.
- A provider returning secrets with a target lacking `syncSecrets()` aborts; a fake secret target receives values only through the separate channel.

**API behavior**

- GET overview/list performs zero provider calls and zero DB status mutations.
- Unknown provider appears as drift/error in the response without a GET write. `describeTargets()`/`describeProjects()` are called once per provider batch, results are keyed by `${tenantId}:${projectKey}`, identical project keys in different tenants cannot collide, and `projectLabel` falls back to `project_key` when no label is available.
- Verification updates successful/attempt timestamps correctly on every accepted explicit click, including an unchanged healthy result; detached verification returns 409; detach requires a reason, writes audit and cannot be undone by verify/sync.
- Provider timeout/abort returns a bounded error and never marks resources ready; paginated list enforces max 100 and safe filters.
- New page/component tests cover German status copy, drift banner, filter/action behavior and lazy route wiring.

### 10.2 PluraDash repository tests

- Missing `SS_PLURADASH_D1_API_TOKEN` or account ID → `unconfigured`, no crash and no secret exposure.
- Edge-DB creation creates no binding; explicit link to `workspaceRepoId` + `APP_DB` becomes ready only after verification. Failed initial verification inserts no row and holds neither handle nor exclusive-resource slot.
- Tenant A's Edge-DB or `workspace_repos` UUID cannot be linked to Tenant B's project (403/404); second project sharing the same Edge-DB or a different live resource on the same handle → 409 without overwrite.
- Detach followed by a normal CMS publish/fresh sync evidence leaves the detached row unchanged; claiming the resource for another repo succeeds without resurrecting the old row or raising `23505`. Rebinding the same handle creates a fresh `binding_id` and separate audit history.
- Lifecycle/schema/initial-backfill/recovery start increments `sync_generation`, clears `ready_generation` and marks Core non-ready; stale completions are discarded; only the current generation can record fresh ready evidence. Routine incremental sync on an already-ready row increments only the fence—no ready invalidation, Core call or audit pair—and transitions only on actual failure/recovery. Plugin triggers call Core RPCs in `provider_sync` mode and issue no direct Core DML; explicit verification uses `explicit_verify` mode.
- Simulated CF 401/403 maps Edge-DB + linked binding to `auth_error`; transient failure maps to `degraded`.
- Platform probe success alone changes nothing. Explicit recovery verifies each resource with direct reconcile; only successful resources return to active/ready.
- Delete failure remains retryable; success detaches before row removal; a repeated delete receiving 404 completes detachment rather than wedging.
- Downmigration detaches all D1 bindings and refuses to imply that live cloud resources were deleted; reinstall requires explicit verification.
- Repo unassignment disables the target and detaches its bindings; reassignment does not auto-ready them.
- Adapter package tests (B4 prerequisite): expected-tenant pinning, JWKS verification, published/grant visibility and server-side ED-10 read-path projection.

### 10.3 End-to-end deploy verification (B4)

- An agent tarball/tree containing a tampered `wrangler.jsonc` pointing at another tenant's D1 ID is rejected before commit/CI; the compiled tree contains only the authenticated tenant's resolved ID.
- Missing required handle or drifted manifest aborts before Octokit touches Git.
- A green dev build followed by an artifact-affecting binding/resource/baseline change produces `409 stale-bindings`; a new dev push/build is required. A routine content publish with unchanged deploy configuration does not.
- A stale R2 session that omits compiler-owned files does not delete them or conflict; direct unexplained edits to compiler-owned paths are rejected, and fresh output replaces them deterministically.
- Production merges the exact green SHA and only then updates `last_deployed_at`.
- A legacy repository with neither opt-in nor manifest follows the existing push/deploy behavior unchanged; an opted-in target without a manifest and a non-opted-in target with a manifest both fail closed.
- An opted-in production deploy with a legacy build row lacking `builtCommitSha` is rejected rather than using the legacy compatibility allowance.
- Live D1 verification confirms the generated native binding works without any runtime Specy binding-resolution request and without a D1 API token in the client repo.

### 10.4 Live Postgres tests (PAT-gated, local `postgres-tests/`)

Verify real RLS/RPC privileges, partial active-handle and exclusive-index behavior under concurrent inserts, immutable detached history, generation fencing and forward transitions, Core-RPC status mapping/audit, deploy-target default uniqueness and migration idempotency. Keep destructive tests in a throwaway schema/project; plugin-internal tests remain in the PluraDash repository.

---

## 11. Documentation and rollout impact

At implementation time:

- Add the authoritative contract to `specs/platform/project-resource-bindings.md` and register it in `specs/platform/README.md`.
- Register both new targets in `specs/agents/plugin-hooks.md` with target, scope, kind, dispatch point, context shape and wired status; run `npm run hooks:sync` and lint.
- Cross-link `specs/platform/binding-management.md` to explain **BIPS Worker infrastructure intents vs Project Resource Bindings**, and link the PluraDash sync/deploy contract to the new opt-in compilation flow.
- Plugin contracts, migrations, UI and change records belong in the PluraDash repository; do not commit `plugins/pluradash/` to Core.
- Record Core work in `specs/changes/` with Summary, Files Added, Files Changed and database/runtime/API impact. No deployment-state component is needed for tenant binding rows.

---

## 12. Explicit non-goals and pre-existing gaps

1. **Multi-project Edge-DB sharing is not approved.** It requires project-aware D1 tables, sync, grants, config, quota and client authorization. The current native mirror cannot safely provide it.
2. **`@specy/edge-runtime` does not exist.** Its package ownership, versioning and security contract must be frozen before B4. B1–B3 are deliberately useful without it.
3. **Real GitHub Actions secret synchronization is deferred.** The first D1 provider needs no runtime secret; generic secret-bearing providers must justify the target implementation later.
4. **A formal `public.projects` registry is deferred.** The opaque `project_key` contract is intentional and EUPL-safe; it is not a claim that project identity is unimportant.
5. **Existing plan-only Edge-DB safeguards are not assumed.** The current plugin migrations do not contain the older plan's workspace-delete guard on `public.tenants` or owner-transfer re-stamping trigger. Those risks need a separately reviewed lifecycle change (and must respect plugin migration schema rules); this plan does not claim BD-6 solves workspace deletion or ownership-transfer quota behavior.
6. **Retroactive allowance revocation is unchanged.** Current quota enforcement is creation-time. Deploying an already active Edge-DB checks resource health/ownership, not a new K10 entitlement. Changing that product behavior requires an explicit revision.

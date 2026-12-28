# RBAC Rework — Two-Tier Tenancy, Scoped Roles & Objects Engine (v2)

> **Status:** Implemented (dev) — Phases A–C shipped to the dev deployment
> (`specy-dev`); migrations `202612010001`–`202612010008` applied.
> Implementation record: [`../changes/2026-11-28-rbac-rework.md`](../changes/2026-11-28-rbac-rework.md)
> · shipped contract reference: [`../auth/rbac-two-tier-tenancy.md`](../auth/rbac-two-tier-tenancy.md)
> · §8 runtime test matrix (live-DB claim fixtures, RLS policy matrix,
> `patch_object` conformance) still to be executed against dev before
> production rollout.
> **Date:** 2026-11-28
> **Companion plan:** [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md) — builds on this plan; must not start before §6 prerequisites ship.
> **Related:** [`../auth/authentication-authorization.md`](../auth/authentication-authorization.md) · [`../platform/multi-tenancy.md`](../platform/multi-tenancy.md) · [`../auth/api-tokens.md`](../auth/api-tokens.md)

**Scope:** the platform-wide RBAC/tenancy substrate — two-tier tenant isolation (`tenant_id` + `sub_tenant_id`), workspace-scoped roles in the JWT, audience enforcement, PAT pinning, the core `objects` engine with field-level RBAC and optimistic locking, and the hard multi-tenancy cutover.

**Out of scope:** B2B2C invite onboarding, Durable Objects realtime tier, customer D1 contract (companion plan).

---

## 1. Design Constraints

Non-negotiable constraints derived from the current codebase. Every phase below must respect them.

| # | Constraint | Consequence |
|---|---|---|
| K1 | Claims are written as **top-level** JWT claims by `custom_access_token_hook` (never under `app_metadata`) | All new claims (`sub_tenant_id`, `tenant_roles`, `is_tenant_admin`, `token_audiences`) follow the same pattern |
| K2 | Supabase GoTrue validates the standard `aud` claim internally (`getUser()`, `refreshSession()`, PostgREST) — it must stay `"authenticated"` and must **not** be overridden | Audience entitlement is emitted as a separate top-level claim **`token_audiences: string[]`**; surfaces enforce membership (`requiredAud ∈ claims.token_audiences`). The standard `aud` claim is untouched — no override spike needed |
| K3 | Shipped migrations are immutable (re-runs must reproduce identical state) | Hook changes = **new** migrations with `CREATE OR REPLACE FUNCTION` (precedent: `202609290001_repair_current_user_roles_json_claims.sql`); never edit existing files |
| K4 | The `objects` table **exists** (`migrations/objects.sql`): inline `schema jsonb` (no `schema_id`), global `unique(slug)`, `status ∈ {published, archived}`, `api_enabled`/`requires_auth`, `tenant_id`/`owner_user_id` with insert defaults, admin-tier RLS | Phase B is an **ALTER** series + backfill, not a CREATE |
| K5 | `current_tenant_id()` feeds **insert DEFAULTs on ~15 tables** | Active-tenant switching must redefine it consistently (see D4) |
| K6 | Migration registration: date-prefixed idempotent files in `scripts/lib/migration-order.mjs` (`MIGRATION_ORDER_CORE`); `202610120001_repair_catalogue_product_aggregate_rpcs.sql` must stay the **last** entry. Core migrations are **forward-only** — `migrations/down/` does not exist for core (rollback = `scripts/lib/db-snapshot.mjs` snapshots); downmigrations remain a *plugin-install* requirement only | All new migrations registered above the repair-RPC tail; snapshot taken before each cutover migration |
| K7 | `createSupabaseAdminClient` is prohibited for user-facing content operations | Only two documented exceptions may be added: publish-token validation and the DO write-behind flush (companion plan) |
| K8 | UI text is German; no technical/meta documentation in the UI | Console changes in Phases A–C |

---

## 2. Target Claim & Isolation Contract

Corrected claim contract (top-level, hook-minted):

```jsonc
{
  "sub": "user_uuid",
  "aud": "authenticated",                 // standard claim — UNTOUCHED (K2)
  "token_audiences": ["specy-console", "specy-mcp", "specy-objects-do", "specy-customer-app"], // NEW — entitled surfaces (K2)
  "user_roles": ["user"],                 // platform roles (unchanged semantics)
  "is_agent": false,                      // unchanged
  "tenant_id": "customer_workspace_uuid", // ACTIVE tenant (was: default tenant)
  "sub_tenant_id": "sub_tenant_uuid",     // NEW — sub_tenants.id; null for staff/root scope
  "tenant_roles": ["editor"],             // NEW — roles within the active membership
  "is_tenant_admin": false                // NEW — derived from active membership row
}
```

Two-tier isolation:

| Principal | `tenant_id` | `sub_tenant_id` | Effective boundary |
|---|---|---|---|
| Customer staff/admin | `<tenant>` | `NULL` | Full workspace: all objects and sub-tenants within `tenant_id` |
| End-user | `<tenant>` | `<sub_tenant>` | Strictly `(tenant_id, sub_tenant_id)` rows |
| Super-admin | membership only | membership only | Platform tables (`system_config`, `managed_secrets`, plugin registry, grants ledger) always; tenant data **never implicitly** — only via a real, self-granted, time-boxed `tenant_users` membership (operator script, **not exposed via API**) |

---

## 3. Current-State Baseline

- **Identity:** Supabase Auth password sessions (console), OAuth 2.1 + PKCE (MCP), PATs (`spc_…`, hashed, transparently exchanged for real sessions). Validation centralized in `verifyAuthSession()` (`api/lib/auth.ts`).
- **Claims today:** `user_roles`, `is_agent`, `tenant_id` (= default tenant, **without membership validation**).
- **RBAC today:** hierarchical `user < admin < super-admin` (`requireAppRole`); exact-match flat roles (`requireAnyJwtRole`: `support`, `agent`, plugin roles).
- **Tenancy v1:** `tenants` / `tenant_users` (`is_tenant_admin`, status `active`/`invited`/`suspended`); RLS helpers (`current_user_id()`, `current_user_roles()`, `is_super_admin()`, `is_content_admin()`, `is_tenant_member()`, `is_tenant_admin()`, `can_administer_user_in_tenant()`, `can_access_owned_row()`, `can_insert_owned_row()`); `tenant_storage_*` ledger.
- **Objects today:** admin-authored JSONB (`api/routes/objects.ts`), whole-`data` PATCH, no versions, no sub-tenants, no field-level RBAC, no realtime.

---

## 4. Implementation Plan

### Phase A — Auth & Tenancy Foundations

**Migrations** (per K3/K6):

1. `2026MMDD0001_tenant_scope_foundation.sql`
   - `ALTER TABLE public.tenant_users ADD COLUMN IF NOT EXISTS sub_tenant_id uuid` + FK → `public.sub_tenants(id)`; `ADD COLUMN IF NOT EXISTS tenant_roles text[] NOT NULL DEFAULT '{}'`.
   - New table `public.sub_tenants` (`id`, `tenant_id` FK, `slug`, `name`, `status`, `created_by`, timestamps; unique `(tenant_id, slug)`; RLS: tenant members read, **tenant admin write** — super-admin gains write only via a self-granted tenant-admin membership per Phase C). Semantics: `sub_tenant_id = NULL` stays the **staff/root wildcard** (full-workspace scope); concrete rows scope end-users.
   - Active-tenant mechanism per **D4 (corrected)**: active workspace state lives on **`user_profile.active_tenant_id uuid NULL`** (per-user, no row collision — `tenants.default_for_user_id` is a one-column-per-workspace marker and can never represent two members' active state; it is also **not read** by `default_tenant_for_user()`, which resolves from `tenant_users` ordering). `current_tenant_id()` is redefined as: `active_tenant_id` when an **active** membership exists, else the existing membership-ordering fallback — insert defaults (K5) behave identically for users who never switch. **Guard against direct writes:** own-row update RLS on `user_profile` would otherwise let a client `UPDATE user_profile SET active_tenant_id = …` bypass `switch_active_tenant()` — a `BEFORE UPDATE OF active_tenant_id` trigger on `user_profile` enforces that the new value is `NULL` or backed by an **active** `tenant_users` row for the profile's `user_id`.
   - **No `root` backfill row**: `sub_tenants` starts empty. `sub_tenant_id IS NULL` is the **sole** representation of workspace-root scope; concrete rows exist only for sub-tenants a tenant actually creates. (A backfilled `root` row would invite accidental assignment of its UUID, isolating rows away from NULL-scoped staff/objects.)
   - RLS on `sub_tenants`; helper `public.current_sub_tenant_id()` reading the claim.
2. `2026MMDD0002_custom_access_token_hook_v2.sql` — `CREATE OR REPLACE FUNCTION public.custom_access_token_hook`, **built on the current final hook body in `migrations/Auth/Access_hook_plugin_claims.sql`** (the last per-feature extension — it wraps the OAuth-claims hook and merges `public.plugin_claims` registry resolvers; the older `Access_hook_oauth_claims.sql` body is **not** the baseline). The v2 body must preserve, unchanged: core-claim emission, the plugin-claim merge (fail-closed resolver semantics, byte budgets), and its grants:
   - Resolve **active** membership: an **active** `tenant_users` row for the switched/default tenant → emit `tenant_id`, `sub_tenant_id`, `tenant_roles`, `is_tenant_admin`. Users without an active membership emit **no** tenant claims (stricter than v1 — see invariant CI-6).
   - Keep `user_roles`, `is_agent` emission unchanged.
   - Emit `token_audiences` as the entitled-surfaces array (K2): `specy-console` for console-capable identities; `specy-mcp` for OAuth/PAT flows requesting it; `specy-objects-do`/`specy-customer-app` when the identity holds an active membership with object entitlement. The standard `aud` claim stays `"authenticated"` untouched.
   - **Mint-intent consumption (PAT pinning):** before resolving the active membership, attempt `DELETE FROM public.api_token_mint_intents WHERE user_id = uid RETURNING tenant_id, sub_tenant_id, allowed_audiences` — if a row is returned, **the intent is a scope hint, not authority**: resolve `tenant_roles`/`is_tenant_admin` by joining `public.tenant_users` on `(uid, intent.tenant_id, intent.sub_tenant_id)` with `status = 'active'` (and a live `support_grant_id` when present — revoked or expired memberships mint **no** tenant claims, so `exchangeApiTokenForSession()` rejects the exchange; a suspended/removed member cannot keep minting valid tenant tokens). Otherwise resolve normally. The intent row is short-lived (`expires_at` swept on insert; stale rows ignored) and written by `exchangeApiTokenForSession()` right before the GoTrue magic-link exchange — the hook is the only claim source, so this is the only race-free way to pin without mutating interactive workspace state.
   - **Support-grant expiry check:** refuse to mint tenant claims when the resolved membership carries a `support_grant_id` whose ledger row is revoked or past `expires_at` (see Phase C item 7 — wall-clock expiry has no trigger).
   - **Membership integrity audit/backfill is a hard precondition**: verify every active user (incl. agent accounts) holds an active membership for their default tenant before this migration applies.
3. `2026MMDD0003_aud_helpers.sql` — `public.token_audiences()` (reads the `token_audiences` claim), `public.has_audience(text)`. RLS stays identity-scoped (not surface-scoped); these serve API-route guards. Also creates `public.api_token_mint_intents` (`user_id PK`, `tenant_id`, `sub_tenant_id`, `allowed_audiences text[]`, `expires_at`; no RLS — service-key only) for PAT-pinned minting (Phase A).

**Backend** (`api/lib/auth.ts`, `api/lib/apiTokens.ts`):

- `VerifiedAuthSession` gains `subTenantId`, `tenantRoles`, `isTenantAdmin`, `audiences` (parsed from **`token_audiences`**; legacy tokens → tolerant defaults + `legacyClaims: true` until the cutoff date).
- New guard `requireAudience(c, 'specy-console' | 'specy-mcp' | 'specy-objects-do' | 'specy-customer-app')` — checks `claims.token_audiences`; composes with existing guards; 401s keep the RFC 9728 `WWW-Authenticate` challenge.
- **PAT pinning:** `api_tokens` gains `pinned_tenant_id`, `pinned_sub_tenant_id`, `allowed_aud text[]`. `exchangeApiTokenForSession()` writes a short-lived `public.api_token_mint_intents` row (`user_id`, pinned scope, `expires_at`) immediately before the GoTrue magic-link exchange; the hook consumes it (`DELETE … RETURNING`, Phase A item 2) and mints claims from the pinned scope — pin verification against the minted claims then succeeds without mutating the user's interactive active-tenant state. Concurrent exchanges for the same user with *different* pins race on the single intent row: the loser gets a pin mismatch → 401 retry (automation-only path, acceptable; document it). Mismatch on verify → 401 `token-exchange/pin-mismatch`. PAT creation (`api/routes/tokens.ts`, MCP `agent_tokens_create`) accepts optional pins; unpinned PATs write no intent row and keep current behavior.
- **Super-admin PATs unlocked:** today `POST /api/tokens` returns 403 for super-admin accounts (a leaked super-admin PAT was a god key). Under hard tenancy a super-admin token no longer confers tenant content access, so minting becomes safe. Guardrails: **mandatory** `expires_at` (never-expires rejected) and explicit `allowed_aud` pin; minted-session tenant claims reflect only memberships held at mint time — the PAT-never-exceeds-account-authority invariant is unchanged. `agent_tokens_create` parity; no-chaining (`viaApiToken`) unchanged.
- **Workspace switch:** `SECURITY DEFINER` RPC `switch_active_tenant(p_tenant_id uuid)` — validates an active membership, updates `user_profile.active_tenant_id` (D4). Claims change only at next mint/refresh; the console switcher must force `supabase.auth.refreshSession()` after the RPC. **Multi-tab race:** tabs on different workspaces share the session — `AuthContext` records the tab's tenant on mount/switch and, when `onAuthStateChange` (`TOKEN_REFRESHED`) delivers a token with a different `tenant_id`, warns or hard-reloads the tab instead of silently re-scoping it.

### Phase B — Core `objects` Engine (field-level RBAC)

4. `2026MMDD0004_objects_tenancy_upgrade.sql` (ALTER, per K4):
   - `objects.sub_tenant_id uuid NULL` + FK → `sub_tenants`; backfill `NULL` (existing rows stay root-scoped).
   - `objects.version bigint NOT NULL DEFAULT 1`, `objects.realtime_enabled boolean NOT NULL DEFAULT false` (consumed by the companion plan).
   - Indexes `(tenant_id, sub_tenant_id)`, `(tenant_id, slug)`; global `unique(slug)` → `unique(tenant_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(slug))`. The markdown `share_slug` index (`idx_objects_tenant_share_slug_unique`) is **already tenant-scoped** and remains unchanged. Slug-collision backfill: keep first, rename rest with `--v2` suffix, log renames.
   - New table `public.object_role_policies` (`id`, `tenant_id`, `sub_tenant_id NULL`, `role_name text`, `read_paths text[] DEFAULT '{}'`, `write_paths text[] DEFAULT '{}'`, unique `(tenant_id, coalesce(sub_tenant_id…), role_name)`; RLS: tenant admin manages, members read).
   - New helper `public.can_access_tenant_scope(p_tenant_id, p_sub_tenant_id)` — true for staff-level callers (root membership, tenant admin, content admin per Phase C state) **or** exact claim-pair match.
   - **RLS rewrite for `objects`:** tenant-scope CRUD for staff; **end-users have no direct `SELECT` policy** — they read via `get_object`/`list_objects_for_caller()` RPCs with read-path projection (see item 5) and mutate exclusively via `patch_object`; anon published policy unchanged; **direct `UPDATE`/`DELETE` blocked for the end-user tier**.
   - **Product/event projection compatibility:** `sync_product_object_from_product_trigger` / `…_event_trigger` (`202610040005`) run as `SECURITY DEFINER`, so the RLS rewrite must not remove their function grants or break their upsert path; the `objects.version` trigger must keep firing on projection updates. Verify both after the rewrite (test below).
   - Update trigger bumps `version = version + 1` (keeps `api/routes/objects.ts` staff flows working).
5. `2026MMDD0005_patch_object_rpc.sql` — `public.patch_object(p_object_id uuid, p_patch_ops jsonb, p_expected_version bigint)`, `SECURITY DEFINER`, `REVOKE EXECUTE FROM anon`:
   1. Resolve row `FOR UPDATE`; require `can_access_tenant_scope(row.tenant_id, row.sub_tenant_id)`; **refuse system-projected objects** (`source_product_id IS NOT NULL` or the event-source equivalent — see `202610040004`/`202610030001`): projected rows are owned by the product/event pipeline, and a manual patch would be silently overwritten by the next sync.
   2. Optimistic lock: `row.version = p_expected_version` else raise with `current_version` in `errdetail`.
   3. Validate RFC 6902 ops (`add/remove/replace/move/copy/test`); check every touched pointer against the caller's merged `write_paths` from `object_role_policies` (root staff / tenant admin / full-write role bypass). **Pointer security rules:**
      - Segment-boundary matching: a `write_path` `p` matches a touched target `t` only when `t = p OR t LIKE p || '/%'` — `/item` must match `/item` and `/item/…`, **never** `/items/0`. The policy wildcards `'/'` (or empty) match everything.
      - `move`/`copy` dual validation: `move` mutates both `from` (removal) and `path` (insertion) — **both** must pass `write_paths`; `move` and `copy` both read `from` — `from` must also pass the caller's `read_paths`.
      - plpgsql pointer helpers only — no dynamic SQL; reject embedded NUL, non-integer indices, `-` outside `add`.
   4. **Read projection:** `object_role_policies.read_paths` is enforced in Postgres, not only in the realtime layer — `patch_object` filters its returned `data` to the caller's `read_paths` (restricted end-users never receive unread fields in the response payload); root staff / tenant admin / full-read roles receive full `data`. The companion DO layer applies the same read-path filter per peer on broadcast.
   5. Apply atomically, `version + 1`, return `{version, data}` (projected per 4).
   - **`read_paths` on direct reads:** Postgres RLS filters rows, not JSONB keys — a restricted end-user querying `objects.data` via PostgREST directly would receive unprojected data. Direct `SELECT` on `objects` is therefore **staff-tier only** (the select policy requires the staff/root scope, not just the exact claim-pair match). End-users read via new `SECURITY DEFINER` RPCs `get_object(p_object_id)` / `list_objects_for_caller()` which verify scope + entitlement flags and project `data` through a shared SQL helper `public.project_object_data(p_tenant_id, p_sub_tenant_id, p_data)` (intersect with the caller's merged `read_paths`).
6. **API/MCP surface:** staff endpoints as today (versioned responses); end-user reads served by `get_object` / `list_objects_for_caller()` RPCs (scope + entitlement + read-path projection — RLS grants end-users no direct `SELECT`); end-user mutations via `POST /api/objects/:id/patch` → `patch_object()`. MCP object read/patch tools gated by the `specy-objects-do` audience + `tenant_roles`.

### Phase C — Hard Multi-Tenancy Cutover

7. `2026MMDD0006_tenant_support_grants.sql`
   - **Semantics:** a super-admin holds **no implicit tenant content access and no viewing rights per se**. To work in a workspace, a super-admin becomes a **member like any other user** — rights come from the ordinary `tenant_users` membership + `tenant_roles`, evaluated by the same RLS helpers as everyone else.
   - `public.tenant_support_grants` is a **self-grant ledger + expiry mechanism**: (`id`, `tenant_id`, `support_user_id` = the super-admin, `granted_by` = self, `reason`, `expires_at`, `revoked_at`, timestamps; audit trigger → `tenant_support_grants_audit`). Creating a grant creates the matching `tenant_users` membership; **revocation** (an UPDATE) may flip the membership to `suspended` via trigger. **Wall-clock expiry has no trigger** — Postgres fires nothing when `expires_at` passes — so expiry is instead enforced **directly inside the access helpers**: `tenant_users` gains `support_grant_id uuid NULL REFERENCES public.tenant_support_grants(id)`, and `is_tenant_member()`, **`is_tenant_admin()`, `can_administer_user_in_tenant()`**, `can_access_tenant_scope()`, and the hook all require, when `support_grant_id IS NOT NULL`, a ledger row with `revoked_at IS NULL AND expires_at > now()`. Including the admin helpers closes the escalation path where an expired support grant could still perform tenant-admin mutations (`tenant_users`, `object_role_policies`, `frontend_publish_tokens`). Revocation and expiry therefore cut RLS off instantaneously with zero cron dependency.
   - **Self-grant is NOT exposed via API or UI:** no Hono route, no console surface, no MCP tool. Only invocation path: operator runbook script (`scripts/support-access.mjs`) with service credentials; any DB-level RPC variant is `REVOKE`d from `authenticated`/`anon`. Script enforces: verified super-admin actor, reason required, max-duration cap; every self-grant is audited.
   - `public.has_active_support_grant(p_tenant_id)` exists **only as a consistency guard** (super-admin memberships need a live ledger row) — never an access path.
   - Super-admin keeps unconditionally: platform tables, grants ledger, migrations/platform operations (existing super-admin-only policies).
   - Console (German): `/admin` gains **no** workspace-access surface for super-admins; runbook + docs describe the script. UI copy implying global content visibility is removed.
8. `2026MMDD0007_rls_hard_tenancy_cutover.sql` (**last** content-RLS change; after 7):
   - Rewrite `can_access_owned_row()` and `can_access_tenant_scope()` so **no role grants implicit tenant content access**: remove `is_super_admin()` and the global reach of `is_content_admin()` entirely. Tenant access flows exclusively through ownership + membership checks (`is_tenant_member`, `is_tenant_admin`, `can_administer_user_in_tenant`).
   - Replace every identified policy site with helper calls — never inline role literals — including: 26+ `is_super_admin()` sites in the 20260524 series; admin-tier `authenticated` selects on `objects`, `pages`, `page_schemas`, `forms`, `llm_specs`; and the webhook subscription policies from `202611250001_webhook_subscriptions.sql` (**only the `is_super_admin()` arm** — the `is_support()` arm is preserved per D10). The `support`-role policies from `202609090002_support_role_core_rls.sql` are **explicitly excluded** from the rewrite (D10).
   - **Webhook provisioning path (D12):** add a tenant-member path — an active member with a designated role manages own-tenant subscriptions — so normal automation accounts (n8n) can self-provision; operator cross-tenant provisioning works only via self-granted membership. The `is_support()` arm of the webhook policies is preserved verbatim (D10).
   - **Support-role treatment (D10 — resolved):** the `support` role is the **central paid-service entitlement claim** and **must not lose privileges**. It remains a documented global-role exception: all `is_support()` RLS policies (`202609090002_support_role_core_rls.sql`, KB, logs, tenant storage, PluraDash settings) and the `requireAnyJwtRole(['support', …])` route gates stay **unchanged**. The cutover strips only the implicit `super-admin`/`admin` (content-admin) reach — never `support`. Where a policy pairs `is_super_admin() OR is_support()` (e.g. webhooks), only the super-admin arm is removed (super-admin operates via self-grant membership); the support arm is preserved verbatim.
   - **Global `llm_specs` (system-owned) preserved like `page_schemas`:** `202608030003`/`202608030004` establish global specs with `public_select_global_llm_specs` (published + `is_public`) and admin-tier management by role literal. The cutover keeps: (i) authenticated/anon read access to global published+public specs — agent and MCP flows depend on it, (ii) management of global specs as a **platform surface** (super-admin) — global specs are not tenant data and require no self-grant. Tenant-owned `llm_specs` follow the ordinary membership rules.
   - **RLS published clauses — kept with one narrowing:** the broad authenticated published branches (`authenticated_select_pages … or status='published'`; the forms `or (status='published' and (share_enabled or api_enabled))` clause) are preserved for unflagged resources. **Publish-token closure applies to both tiers:** `AND NOT api_token_required` is added to the **authenticated cross-tenant published branch** as well as the anon policies — otherwise a logged-in user from another tenant satisfies the published branch and bypasses the publish token entirely. The membership/ownership branches stay **unfiltered** so the resource's own members can still read token-gated resources in the console.
   - Preserve: system-owned `page_schemas` visibility (`owner_user_id IS NULL` → all authenticated; migration-7 lesson), anon published surfaces, platform tables already locked to super-admin.
9. **Frontend publish tokens — optional bearer security for published content (D11 resolution):**
   - **Opt-in feature, additive only:** everything below is inert by default. `api_token_required` defaults to `false` on every existing row, no existing route, policy, share page, or consumer changes behavior until a tenant admin explicitly enables the flag on a resource. The migration is additive (no data backfill, no policy rewrite of unflagged rows); the downmigration drops the column and table. No token is ever generated for a resource that does not opt in — existing publish flows complete exactly as before. UI rollout may be gated behind the existing feature-flag system (flag behavior itself is not surfaced in the UI, per K8).
   - `2026MMDD0008_frontend_publish_tokens.sql` — two parts:
     1. `public.frontend_publish_tokens` (`id`, `tenant_id`, `label`, `surfaces text[]` ⊆ `{pages, objects, forms}`, optional per-resource scope (schema/object/form ids), `token_hash` unique, `expires_at`, `revoked_at`, `created_by`, timestamps; RLS: tenant admin manages, metadata-only reads). Crypto pattern as PATs — raw value shown once, SHA-256 stored.
     2. **`api_token_required boolean NOT NULL DEFAULT false` added to `public.pages`, `public.objects`, `public.forms`.** Distinct from `objects.requires_auth` (which governs anon-vs-authenticated reads; semantics unchanged) — the new flag gates **all** public/API reads behind the publish-token bearer.
   - **Auto-generation:** only when the flag is enabled — on frontend/page-schema deployment publish with `api_token_required` set (or via tenant-admin dashboard action); the customer embeds the raw token in the frontend's environment variables (e.g. `SPECY_API_TOKEN`). Dashboard rotation/revoke; revocation effective immediately at the route layer.
   - **Bearer gating (route rework):** gating is **read-only** — public form submission endpoints (`POST …/answers` variants) are never token-gated. Public **read** routes enforce the flag: `GET /api/objects/:idOrSlug`, `GET /api/objects/share/:tenantName/:shareSlug` (+ `/o/…`), `GET /api/schemas/:slug/pages` and `GET /api/schemas/:slug/pages/:pageSlug`, and the forms share routes (`GET /share/:tenantName/:shareSlug`, `/s/…`, `…/results`, `…/answers`). Requirement: `Authorization: Bearer <publish token>` matching tenant + surface + scope, else 401. Flag off → openly retrievable (publish = explicitly open API). Token is read-only, never a Supabase session, never console access. **The gate check is centralized** in `api/lib/objectVisibility.ts` (extends `isPublicObjectReadable`) and `api/lib/publicEntityProjection.ts` — routes call the shared helpers rather than scattering checks across `objects.ts`/`schemas.ts`/`forms.ts`.
   - **First-party share pages are exempt:** the Specy-hosted share routes (`ObjectSharePage.tsx`, `FormSharePage.tsx` backends) resolve data server-side inside the Worker and are trusted first-party surfaces; the token gate governs external API consumers. A tenant that wants a share page itself private keeps the resource unpublished instead.
   - **Dashboard API surface:** new `api/routes/publishTokens.ts` — `POST /api/publish-tokens` (tenant admin; body: label, surfaces, optional resource scope, expiry; raw value returned once), `GET /api/publish-tokens` (metadata only — label, prefix, surfaces/scope, expiry, status), `DELETE /api/publish-tokens/:id` (revoke). Per-resource flag accepted on the existing mutation endpoints: `PATCH /api/objects/:id/access` (extended), forms PATCH, and the page-schema publish/deploy endpoint.
   - **Interface implementation (German per K8):**
     - *Objects:* extend the access panel in `ObjectEditor.tsx` (backed by `PATCH /api/objects/:id/access`) with the `api_token_required` toggle next to the existing `api_enabled`/`requires_auth` switches; the datastream approval view (`ObjectDatastreams.tsx`, `requested_api_enabled` flow) mirrors the flags read-only.
     - *Forms:* extend the share/API section in `FormEditor.tsx` (where `api_enabled`/`requires_auth` are edited today) with the same toggle; badge in the `Forms.tsx` list updated.
     - *Pages:* add the option to the publish/deploy flow in `PagesSchemaDetail.tsx` — when publishing with the flag set, the token is auto-generated scoped to the tenant + `pages` surface (or the schema) and displayed **once** with the env-var handoff (`SPECY_API_TOKEN`) for the frontend's environment configuration.
     - *Token management:* publish-token administration on the Admin → API page (`VerwaltungApi.tsx`, next to PAT management): list with label, prefix, surfaces/scope, expiry, status; create/rotate/revoke actions; raw token shown once with a copy-now warning (same UX pattern as PAT creation).
     - *Deployed frontend behavior:* public API calls from published frontends attach `Authorization: Bearer ${SPECY_API_TOKEN}` (token from the frontend's environment variables); the frontend integration documentation (`specs/agents/frontend-integration-manifest.md`) is updated accordingly, including 401 handling for stale/rotated tokens.
   - **Validation path:** Worker-side hash lookup (reuse `apiTokenCrypto`); on match, admin-client queries **strictly filtered** by the token's `(tenant_id, surface, resource scope)` — documented, audit-logged exception (K7).
   - **PostgREST bypass closure:** when the flag is set, the **anon** RLS select policies and the **authenticated cross-tenant published branches** (Phase C item 8) additionally require `NOT api_token_required` — the resource's own members keep read access via the unfiltered membership branch. Flagged rows are reachable cross-tenant **only** through the validated route.
   - **Console condition:** console list/detail interfaces never render other tenants' published content regardless of RLS published reads — interface queries stay tenant/membership-scoped (interface-scoping test).
10. **Plugin authorization hook system:** core-provided authz layer so plugin↔core overlaps are handled exclusively through hooks:
    - New api-scope hook targets implemented in a new **`api/lib/authzHooks.ts`** module (matching the `*Hooks.ts` dispatcher convention — `tenantStorageHooks.ts`, `queueHooks.ts`, `mcpHooks.ts`, …) and dispatched via the generated `api/plugin-hooks.ts` registry, validated by `scripts/ensure-registry.mjs` (**must** be registered in `../agents/plugin-hooks.md` or `npm run build` fails):
      - `authz.session.enrich` (api, transform) — context `{ userId, roles, tenantId, subTenantId, tenantRoles, isTenantAdmin }`; plugins attach plugin-scoped flags consumed by their own routes. Core never consumes the enrichment.
      - `authz.access.decide` (api, transform) — dispatched from the shared guards; context `{ surface, action, tenantId, resource }`. **Boundary rule:** plugins contribute decisions only for surfaces they own; core surfaces are decided by core alone.
    - Interop guards in `api/lib/auth.ts` for plugin routes: `requireTenantMember(c, tenantId)`, `requireTenantRole(c, tenantId, roles)` — plugins use these instead of raw role literals; membership model enforced uniformly. Existing guards remain for platform-role gates.
    - PluraDash migrates the flows that depended on **implicit super-admin reach** (GitHub-app assignment, organization admin) onto these guards/hooks **in the plugin repo**; `support`-role flows (paid-service entitlement checks, storage tiles) are **unchanged** per D10. No tenancy logic in core files for plugin purposes (EUPL boundary unchanged).
11. **Backend alignment:** admin-client rule per K7; super-admin platform routes keep `requireAppRole('super-admin')`.

### Sequencing & Safety

- Phases strictly ordered A → B → C; grants tooling (7) lands **before** the RLS strip (8).
- Legacy-token window: cached sessions minted pre-v2 lack the new claims — guards treat missing claims as "staff/root, no tenant roles" until a documented cutoff date, then strict.

---

## 5. Compatibility Invariants (must-not-break)

Each invariant is a verified current behavior; shipping must not regress it. Violations are release blockers.

| # | Invariant | Handling in this plan |
|---|---|---|
| CI-1 | n8n trigger provisioning works via support/super-admin PATs today (webhook RLS `is_super_admin() OR is_support()`; documented in `specs/agents/n8n-integration.md`) | Webhook policy rework adds the tenant-member path (item 8, D12); the `is_support()` arm is preserved verbatim (D10); super-admin cross-tenant provisioning via self-grant |
| CI-2 | PluraDash support console reads via cross-tenant RLS (`is_support()` on core tables, storage tiles, logs routes); `support` is the central auth claim for paid services | **Preserved by design (D10 resolved):** the `support` role keeps all privileges — a documented global-role exception, excluded from the cutover. Only super-admin/admin reach is stripped; super-admin visibility behind shared `is_super_admin() OR is_support()` policies becomes membership-scoped while the support arm stays global |
| CI-3 | PluraDash admin flows (GitHub-app assignment, org admin) | Fixed **in the plugin repo** using the item-10 hooks/guards; core ships the hook system; plugin-repo audit required |
| CI-4 | The **existing super-admin account must retain full access to every workspace it is a member of** post-cutover (no hard break) | Policy matrix test includes the production super-admin fixture; losing unjoined workspaces is the accepted soft break (self-grant restores) |
| CI-5 | Published content stays retrievable (open API); no user sees another tenant's published content in their console interface; edit access stays membership/ownership-scoped | Route-layer publish tokens (item 9); RLS published clauses preserved for unflagged resources (`AND NOT api_token_required` added to the cross-tenant published branches, anon + authenticated); console interface-scoping test |
| CI-6 | Every active user has an active default membership before hook v2 (v1 hook emits `tenant_id` without membership validation — v2 does not) | Membership integrity audit/backfill as hard precondition (Phase A) |
| CI-7 | Preserved surfaces: system-owned `page_schemas` visible to all authenticated; global/system `llm_specs` (published + `is_public`) readable and platform-managed; anon published pages/objects/forms/specs; platform tables super-admin-only | Explicitly preserved in items 8–9 |
| CI-10 | **Product/event → object projection pipeline keeps working** (`sync_product_object_from_*_trigger`, SECURITY DEFINER): product/event updates still sync their projected `objects` after the RLS rewrite; `patch_object` and DO write-behind refuse system-projected rows (`source_product_id` set) so manual patches are never silently overwritten | Projection guards in items 4–5; compatibility test in §8 |
| CI-8 | Existing automation (n8n objects CRUD via PAT of a dedicated member account; staff whole-data PATCH) keeps working | Existing `tenant_users` backfill as root scope (`sub_tenant_id NULL` → path checks bypassed); staff PATCH tier retained (Phase B) |
| CI-9 | **Legacy published content and consumers are untouched by the publish-token feature**: all existing published pages/objects/forms, public share pages (`ObjectSharePage.tsx`, `FormSharePage.tsx`), existing deployed frontends (no env var), n8n public reads, and anon RLS reads behave exactly as before | Publish tokens are strictly opt-in: default `api_token_required = false` everywhere, additive migration with downmigration, gating applies only to explicitly flagged resources, no token generation on legacy publish flows, UI rollout feature-flag-gated (item 9). Regression test: unflagged resources must produce byte-identical behavior on the public routes |

---

## 6. Prerequisites for the Companion Plan

| # | Prerequisite | Consumed by (companion) |
|---|---|---|
| P1 | `sub_tenants` + `tenant_users(sub_tenant_id, tenant_roles)` with RLS | Invitations, DO routing/scoping |
| P2 | Hook v2 claim contract (`tenant_id`, `sub_tenant_id`, `tenant_roles`, `is_tenant_admin`, `token_audiences` incl. `specy-objects-do`, `specy-customer-app`) | All phases |
| P3 | `requireAudience()` (reads `token_audiences`) + PAT pinning (`allowed_aud`, mint-intents) | Plugin routes, D1 verification contract |
| P4 | `can_access_tenant_scope()`, `objects.version`/`realtime_enabled`, `object_role_policies`, `patch_object()` | DO patch pipeline, write-behind |
| P5 | `switch_active_tenant()` + refresh semantics | Invite accept, workspace switcher |
| P6 | Hard tenancy: no implicit super-admin content access; membership-based self-grant (API-unexposed); super-admin PATs with mandatory expiry + `allowed_aud` pin | Paid-tier entitlement cannot be bypassed by platform roles |

---

## 7. Decisions

| # | Decision | Resolution |
|---|---|---|
| D2 | `objects.schema_id` vs inline schema | **Resolved (implementation)** — inline `schema jsonb` kept; `schema_id` deferred until cross-object schema sharing is actually needed |
| D4 | Active-tenant mechanism | **Resolved (corrected)** — `user_profile.active_tenant_id` + `current_tenant_id()` fallback to the existing membership ordering. `tenants.default_for_user_id` is unusable for switching: one column per workspace collides across members, and it is not read by `default_tenant_for_user()` anyway |
| D5 | Audience strategy | **Resolved** — standard `aud` stays `"authenticated"` (GoTrue validates it internally); entitlement is a separate top-level `token_audiences: string[]` claim checked per surface. No `aud` override, no spike needed |
| D6 | Sub-tenant visibility of root objects | **Resolved (implementation)** — exact-pair only (option a): end-users see rows whose `sub_tenant_id` matches their claim exactly; staff/root members see the full workspace. Shared curated content can later be modeled with explicit `shared` sub-tenant rows — no RLS change needed |
| D10 | `support` role under hard tenancy | **Resolved** — `support` retains all privileges; it is the central paid-service entitlement claim and a documented global-role exception. `is_support()` policies and route gates are excluded from the cutover; only the super-admin/admin arms of shared policies are stripped |
| D11 | Published content gating | **Resolved** — publish stays openly retrievable; optional per-resource `api_token_required` bearer gating via frontend publish tokens; console never renders cross-tenant published content; RLS published clauses unchanged |
| D12 | Webhook subscription provisioning after cutover | **Resolved** — tenant-member path for automation + self-grant for operators (CI-1) |

---

## 8. Test & Quality Plan

- **Migrations:** idempotency (double-run), `MIGRATION_ORDER_CORE` registration (`tests/coreMigrations.test.mjs`), **DB snapshot before each cutover migration** (forward-only rollback per K6).
- **Hook v2:** golden claim fixtures per principal (staff / end-user / agent / PAT-pinned); no-tenant-claims behavior for membership-less users; stale-claim repair path; membership-integrity audit job (CI-6); **plugin-claim regression** — plugin-declared claims (`public.plugin_claims` resolvers) still resolve after the v2 hook replaces the function body.
- **Guards:** `requireAudience` matrix (reads `token_audiences`; `aud` asserted untouched as `"authenticated"`); PAT pin path incl. mint-intents consumption (pinned exchange mints pinned claims; unpinned exchange unaffected; concurrent different-pin exchanges → loser 401-retries); pin mismatch → 401 with stage tag; super-admin PAT policy (mandatory expiry + `allowed_aud` pin; unpinned/no-expiry rejected); `requireTenantMember`/`requireTenantRole`; `authz.*` dispatch incl. boundary assertion (plugin cannot gate core surfaces).
- **RLS:** per-table policy matrix (super-admin without membership → 0 rows; with self-granted membership → granted tenant only; tenant admin, staff, end-user exact pair, cross-pair denial, anon published). Must cover CI-1 (webhook member vs self-grant path), CI-2 (support-role **no-regression**: every `is_support()` policy and route gate asserted unchanged; super-admin arm of shared policies membership-scoped), and CI-4 (existing super-admin fixture retains full access to joined workspaces).
- **`patch_object`:** RFC 6902 conformance, path-policy denials, optimistic-lock `errdetail`, concurrent-patch race; **pointer security** — segment-boundary matching (`/item` matches `/item` and `/item/…`, never `/items/0`; wildcard `/` matches all), `move`/`copy` `from` authorized in `write_paths` **and** `read_paths`, no dynamic SQL; **read projection** — restricted callers receive `data` filtered to `read_paths` in the RPC return, `get_object`/`list_objects_for_caller()` projections, full `data` for root/tenant-admin, and a direct-PostgREST-`SELECT` denial test for end-user-tier identities.
- **Projection pipeline (CI-10):** product/event update still syncs its projected object (trigger fires, `version` advances) after the RLS rewrite; `patch_object` returns an explicit error for `source_product_id`-set rows; DO write-behind refuses them.
- **Publish tokens (CI-5, CI-9):** generation-on-publish, raw-shown-once + hash storage, `api_token_required` gating (open without flag; 401 with flag and missing/foreign/expired/revoked token), scope restriction, read-only guarantee, immediate revocation, PostgREST bypass closure, console interface-scoping test; dashboard route tests for `publishTokens.ts` CRUD and the extended access endpoints. **Legacy non-regression (CI-9):** with no resource flagged, public route responses, anon RLS reads, share pages, and existing frontends (no env var) behave identically to pre-migration behavior; the flag only ever narrows a resource that explicitly opted in.
- **Self-grant:** ledger + membership lifecycle (create → operate → revoke flips membership via trigger; **wall-clock expiry enforced inside the helpers** — including `is_tenant_admin()`/`can_administer_user_in_tenant()`, i.e. an expired grant cannot perform tenant-admin mutations on `tenant_users`, `object_role_policies`, `frontend_publish_tokens`); assert **no** API route or `authenticated`-reachable RPC exists for self-grant.
- **Active-tenant writes:** `BEFORE UPDATE OF active_tenant_id` trigger rejects values without an active backing membership; `switch_active_tenant()` is the only sanctioned path; multi-tab race — `AuthContext` tab-tenant tracking, `TOKEN_REFRESHED` with differing `tenant_id` warns/reloads instead of silently re-scoping.
- **Mint intents:** pinned exchange with active membership mints pinned claims; suspended/removed membership at exchange time mints **no** tenant claims (exchange rejected); unpinned exchange unaffected; concurrent different-pin exchanges → loser 401-retries.
- Run `npm run build` (prebuild runs `ensure-registry.mjs`) and the `tests` skill gates before handoff; document the implemented state in `specs/changes/` and promote shipped contracts into `specs/auth/` + `specs/platform/`.

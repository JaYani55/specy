# 2026-11-28 — RBAC Rework: Two-Tier Tenancy, Scoped Roles & Objects Engine

Implementation of [`specs/plans/rbac-rework.md`](../plans/rbac-rework.md) (Phases A–C).

## Summary

- **Two-tier tenancy:** `sub_tenants` table; `tenant_users.sub_tenant_id` + `tenant_roles`; `sub_tenant_id = NULL` is the staff/root wildcard (no backfill row). End-users are scoped to an exact `(tenant_id, sub_tenant_id)` claim pair.
- **Active-tenant switching (D4):** `user_profile.active_tenant_id` + guard trigger; `current_tenant_id()` prefers a membership-backed switch (insert DEFAULTs unchanged for non-switchers).
- **Hook v2:** active-membership tenant claims (`tenant_id`, `sub_tenant_id`, `tenant_roles`, `is_tenant_admin`), `token_audiences` entitlement (K2 — standard `aud` untouched), mint-intent consumption (PAT pinning), support-grant expiry check, plugin-claim merge preserved.
- **Audience enforcement:** `token_audiences()` / `has_audience()` helpers; `requireAudience()` route guard; `requireTenantMember()` / `requireTenantRole()` interop guards.
- **PAT pinning:** `api_tokens` pin columns, `api_token_mint_intents` (service-key only), exchange writes the intent before the GoTrue exchange and verifies the minted claims against the pin (`token-exchange/pin-mismatch`). Super-admin PATs unlocked with mandatory expiry + `allowed_aud` pin.
- **Objects engine:** `objects.sub_tenant_id`/`version`/`realtime_enabled`, tenant-scope slug uniqueness, `object_role_policies`, `patch_object()` (RFC 6902 + pointer security + optimistic locking + read projection), `get_object`/`list_objects_for_caller` projected end-user reads, `POST /api/objects/:id/patch`.
- **Support grants:** `tenant_support_grants` self-grant ledger + audit; revocation trigger suspends the membership; expiry enforced inside the access helpers; operator-only `scripts/support-access.mjs` (no API/UI/MCP path).
- **Hard tenancy cutover:** `can_access_owned_row`/`can_insert_owned_row`/`can_access_tenant_scope` stripped of implicit platform-role reach; webhook policies lost only the super-admin arm (support arm verbatim, D10); authenticated published branches preserved with the publish-token closure.
- **Frontend publish tokens (opt-in):** `frontend_publish_tokens` + `api_token_required` on pages/objects/forms; read-only bearer gating centralized in `api/lib/objectVisibility.ts`; `fpt_` tokens; dashboard management (`/api/publish-tokens`, VerwaltungApi card, ObjectEditor/FormEditor toggles, PagesSchemaDetail token generation with `SPECY_API_TOKEN` handoff).
- **Plugin authz hooks:** `authz.session.enrich` + `authz.access.decide` (boundary rule: plugins decide only `plugin:`-namespaced surfaces); registered in `specs/agents/plugin-hooks.md`.

## Files Added

- `migrations/202612010001_tenant_scope_foundation.sql`
- `migrations/202612010002_custom_access_token_hook_v2.sql`
- `migrations/202612010003_aud_helpers.sql`
- `migrations/202612010004_objects_tenancy_upgrade.sql`
- `migrations/202612010005_patch_object_rpc.sql`
- `migrations/202612010006_tenant_support_grants.sql`
- `migrations/202612010007_rls_hard_tenancy_cutover.sql`
- `migrations/202612010008_frontend_publish_tokens.sql`
- `api/lib/authzHooks.ts`, `api/routes/publishTokens.ts`
- `scripts/support-access.mjs`
- `src/services/publishTokensService.ts`
- `specs/auth/rbac-two-tier-tenancy.md`
- `tests/rbacRework.test.mjs`

## Files Changed

- `scripts/lib/migration-order.mjs` (8 new entries above the repair-RPC tail)
- `api/lib/auth.ts` (session fields, `requireAudience`, interop guards)
- `api/lib/apiTokens.ts` (mint intents, pin verification)
- `api/lib/objectVisibility.ts` (publish-token gate)
- `api/routes/tokens.ts` (pins, super-admin PAT policy)
- `api/routes/objects.ts` (access flag, patch endpoint, gates, datastream flag)
- `api/routes/forms.ts`, `api/routes/schemas.ts` (publish-token gates on public reads)
- `api/index.ts` (`/api/publish-tokens` mount)
- `src/components/objects/ObjectApiAccessControls.tsx`, `src/pages/ObjectEditor.tsx`, `src/pages/ObjectDatastreams.tsx`, `src/pages/FormEditor.tsx`, `src/pages/Forms.tsx`, `src/pages/PagesSchemaDetail.tsx`, `src/pages/VerwaltungApi.tsx`
- `src/types/objects.ts`, `src/types/forms.ts`, `src/services/objectService.ts`, `src/services/formService.ts`, `src/services/apiTokensService.ts`
- `src/contexts/AuthContext.tsx` (multi-tab race guard: `TOKEN_REFRESHED` with a differing `tenant_id` reloads the tab), `src/contexts/ActiveWorkspaceContext.tsx` (switch calls `switch_active_tenant()` + forced `refreshSession()`)
- `specs/agents/plugin-hooks.md`, `specs/auth/README.md`

## Impact analysis

- **Database:** 8 new idempotent core migrations (registered in `MIGRATION_ORDER_CORE`, above the repair-RPC tail). Core stays forward-only (K6); DB snapshot required before `202612010007` (RLS cutover) and `202612010002` (hook v2) in production.
- **Runtime:** hook v2 changes claim emission — tokens minted before the cutover lack the new claims; guards treat them as legacy (`legacyClaims`) until the documented cutoff. Membership integrity audit/backfill (CI-6) is a hard precondition before deploying `202612010002`.
- **API surface:** new `/api/publish-tokens` CRUD, `POST /api/objects/:id/patch`, extended `/api/objects/:id/access` + PUT/POST object payloads with `api_token_required`, PAT pins on `POST /api/tokens`. Public read routes gain 401s **only** for resources that explicitly opted into `api_token_required` (CI-9: unflagged behavior is byte-identical).
- **CI invariants:** CI-1 (webhook member path + support arm), CI-2 (support no-regression), CI-4 (super-admin keeps joined workspaces; self-grant for the rest), CI-5/CI-9 (publish tokens opt-in + console interface scoping), CI-10 (projection pipeline guards). Test coverage in `tests/rbacRework.test.mjs` (static contract tests); the full RLS/claim matrix tests require a live database and are listed in the plan §8.

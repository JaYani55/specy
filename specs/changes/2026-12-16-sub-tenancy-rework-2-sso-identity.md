# 2026-12-16 — Sub-Tenancy Rework 2: Sub-Tenants as SSO-Only Identities (Chunk 1.7)

Implementation of [`specs/plans/sub-tenancy-rework-2-sso-identity.md`](../plans/sub-tenancy-rework-2-sso-identity.md) (rev. 3).

## Summary

Sub-tenants are repositioned from *restricted console users* to **SSO-only
identities**: external applications authenticate them via Supabase Auth (the
ecosystem's single OAuth 2.1 authorization server) and call Specy APIs on their
behalf, seeing only entry-granted content. The data-isolation machinery
(exact-pair RLS, entry grants, lifecycle RPCs) stays byte-identical (CI-28);
the changes reshape the *surface posture*:

1. **Hook v2 re-issue (CI-27/CI-42):** sub-tenant-scoped memberships mint
   tokens **without** `specy-console`. The strip is applied after both
   resolution paths (normal membership resolution *and*
   `api_token_mint_intents` consumption), so a pinned PAT can never smuggle
   the console audience onto a sub-tenant token. The resolution now consumes
   the recorded membership **pair**.
2. **Pair switching (CI-38):** `switch_active_membership(p_tenant_id,
   p_sub_tenant_id)` is the new sanctioned write path for the
   `(active_tenant_id, active_sub_tenant_id)` pair — atomic, guard-trigger
   validated as one unit, root targets reset the sub-tenant pointer.
   `switch_active_tenant(p_tenant_id)` survives as a thin SQL wrapper (no
   signature breakage).
3. **Registration-link permission levels (D37):** `member_level` on
   `tenant_registration_links` — `benutzer` (default; per-registration
   `user_bound` sub-workspace = SSO identity) vs `team` (root staff
   membership = workspace access). Fixed-mode links are DB-constrained to
   `benutzer` (CI-43). Persona-1 duplicate checks are keyed on the **target
   scope**, not the tenant (CI-39); per-registration `benutzer` re-acceptance
   reuses the existing membership idempotently instead of provisioning a
   duplicate sub-workspace.
4. **Claim separation (CI-33/34/35):** platform-feature guards read
   `user_roles` only; workspace content never consults `user_roles`; external
   apps rely on `tenant_roles` + `token_audiences` only. Regression-locked
   statically.
5. **Console gating (CI-31, D34):** the SPA guard keys on the
   `sub_tenant_id` claim — a sub-tenant-scoped session renders the
   `/onboarding` workspace-overview variant (cross-tenant sub-workspace cards
   via `list_my_sub_tenant_memberships()`, independent own-workspace creation,
   personal-workspace fallback) instead of the app shell. The switcher lists
   root memberships only (D40) plus a passive "Externe Zugänge" footer link
   when sub-tenant memberships exist.
6. **Plugin visibility override (D43, CI-45):** `plugins.required_roles` —
   super-admin-managed, PATCH `/api/plugins/:slug/visibility`, replaces the
   plugin-declared `anyRole` baseline when non-null; visibility only (never
   relaxes Worker gates/RLS). UI: "Sichtbare Rollen" editor on `/plugins`
   (super-admin only) with a coherence warning against visible-but-broken
   plugins.
7. **CI-44 repair (plugin repo):** PluraDash `access.anyRole` narrowed back to
   `['support', 'super-admin']` (the strictest route requirement — 29 support
   routes), so plain `user` accounts no longer see broken support pages.

## Files Added

- `migrations/202612160002_sub_tenant_sso_audiences.sql` (hook re-issue, pair
  column + guard, `switch_active_membership`, wrapper, removal hygiene)
- `migrations/202612160003_registration_link_levels_and_plugin_visibility.sql`
  (`member_level` + checks, `list_my_sub_tenant_memberships()`,
  `plugins.required_roles`)
- `api/routes/selfWorkspaces.ts` extensions (`/workspace-state/switch`,
  `subTenantMemberships[]` in workspace-state)
- `src/contexts/PluginVisibilityContext.tsx`,
  `src/services/pluginVisibilityService.ts`, `src/lib/sessionScope.ts`
- `tests/subTenancySso.test.mjs` (19 static contract tests)

## Files Changed

- `migrations/202612060001…` superseded (untouched, immutable) — hook body
  re-issued by `202612160002`
- `api/lib/auth.ts` (`isSubTenantScopedSession`)
- `api/lib/tenantRegistration.ts` (`member_level` validation)
- `api/routes/tenantRegistration.ts` (level branching, scope-keyed Persona-1,
  pair switch, `LINK_METADATA_COLUMNS` + `LinkRow.member_level`)
- `api/routes/selfWorkspaces.ts`, `api/routes/plugins.ts` (visibility PATCH,
  `required_roles` in registry read)
- `src/App.tsx` (provider + claim-keyed guard), `src/AppSidebar.tsx`
  (overrides threading, root-only switcher, "Externe Zugänge" footer)
- `src/pages/Onboarding.tsx` (workspace-overview variant),
  `src/pages/Plugins.tsx` (visibility editor), `src/hooks/usePermissions.tsx`
  (`isSuperAdmin`), `src/services/tenantService.ts` (root-only options),
  `src/services/selfWorkspaceService.ts` (`switchActiveMembership`,
  membership types), `src/plugins/loader.ts` (override parameter),
  `src/types/plugin.ts` (`required_roles`)
- `plugins/pluradash/src/index.tsx` (`anyRole` narrowing, CI-44)
- `scripts/lib/migration-order.mjs` (2 new entries above the repair-RPC tail)
- `specs/plans/sub-tenancy-rework-2-sso-identity.md` (status → implemented),
  `specs/plans/README.md`

## Impact analysis

- **Database:** two idempotent core migrations, registered in
  `MIGRATION_ORDER_CORE` above the repair-RPC tail. `user_profile` gains
  `active_sub_tenant_id` (FK → `sub_tenants`, guarded pair trigger);
  `tenant_registration_links` gains `member_level` (+ two check constraints);
  `plugins` gains `required_roles`. Hook body supersedes the 2026-12-06
  hotfix — DB snapshot recommended before applying (same discipline as the
  RBAC cutover). Core stays forward-only.
- **Runtime:** sub-tenant-scoped tokens lose `specy-console` (legacy tokens
  tolerated via claim-keyed console gating until refresh); membership edits
  now mint through the pair resolution. Existing root-scope users see zero
  behavior change (audience strip is scoped to sub-tenant memberships).
- **API surface:** new `POST /api/workspace-state/switch`, extended
  `GET /api/workspace-state` payload, new `PATCH /api/plugins/:slug/visibility`,
  `required_roles` in the registry read, `member_level` on link create/list.
  Onboarding plumbing (workspace-state, switch, tenants/self) deliberately
  carries **no** `specy-console` audience requirement (CI-41).
- **Tests:** 774 passing (19 new static contract tests in
  `tests/subTenancySso.test.mjs`); `npm run build` green. Live-DB fixtures
  (RLS matrix, claim minting, pair-guard rejections) remain listed in the
  plan §5.

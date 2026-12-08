# 2026-12-07 — Console Published-Scope Fix (RLS)

## Summary

Owner decision: published tenant content is a **public delivery surface, not a
console surface**. The hard-tenancy cutover (`202612010007`) carried a blanket
cross-tenant "published" arm into the **authenticated** select policies of
`pages`, `forms` and `llm_specs` — with the result that every logged-in user
(including fresh self-service `user` accounts with no memberships) could read
other workspaces' published pages/forms through the console (PostgREST with a
user JWT).

The intent was only to keep the **public** surfaces working: frontends fetching
published content with the anon key, share pages, and the public REST delivery
APIs. Those do not go through the authenticated RLS role at all.

## Files Added

- `api/lib/entityVisibility.ts` — pure visibility-explainer computation
- `api/routes/visibility.ts` — `GET /api/visibility/:type/:id` ("Wer kann das sehen?")
- `src/services/visibilityService.ts`, `src/components/visibility/WhoCanViewPanel.tsx`
- `tests/entityVisibility.test.mjs` — 14 unit tests
- `migrations/202612070001_console_published_scope_fix.sql` — redefines the three
  authenticated select policies:
  - `authenticated_select_pages` — membership/ownership only
    (`can_access_owned_row`), plus a system-owned arm (`owner_user_id IS NULL` +
    published + `not api_token_required`).
  - `authenticated_select_forms` — same shape (`share_enabled`/`api_enabled`
    closure preserved on the system-owned arm).
  - `authenticated_select_llm_specs` — membership/ownership plus the global-spec
    arm restricted to `tenant_id IS NULL` (CI-7: agent/MCP spec discovery);
    tenant-owned published+public specs become members-only, enforcing the
    cutover comment's "tenant-owned specs follow the ordinary membership rules"
    that the blanket arm had silently overridden.
- Registered in `scripts/lib/migration-order.mjs` (after the publish-token
  migration, before the enforced-last RPC repair entry).

## Files Changed

- `tests/rbacRework.test.mjs` — new regression test: policy shape (membership
  arm, system-owned-only published arms with token closure, CI-7 global-spec
  restriction), ordering contract, and an assertion that the anon policies are
  not touched by the fix.
- `specs/auth/rbac-two-tier-tenancy.md` — "Console scope of published content"
  section documenting the corrected contract; "Entity visibility explainer"
  section documenting the API/component contract.
- `src/pages/ObjectEditor.tsx`, `src/pages/FormEditor.tsx`, `src/pages/SpecEditor.tsx`,
  `src/pages/PagesSchemaDetail.tsx`, `src/pages/ProductDetail.tsx`,
  `src/pages/EventDetail.tsx`, `src/features/page-builder/PageBuilderPage.tsx` —
  collapsible "Wer kann … sehen?" panel integrated into each editor

## Impact Analysis

- **Database:** three RLS select policies narrowed (authenticated role only).
  Anon policies byte-identical. Idempotent (drop-if-exists + create).
- **Public/legacy REST APIs — unchanged by design (owner requirement):**
  - `GET /api/schemas/:slug/pages` and the product/event aggregate delivery read
    via the **admin client** with explicit `status = 'published'` filters —
    table RLS cannot alter them.
  - Form share/results endpoints and object share meta use admin clients or
    RLS-free RPCs (`get_object`/`list_objects_for_caller` with their own
    published logic).
  - Revalidation APIs use the admin client.
  - Anon-key PostgREST reads keep the published branches.
- **Console behavior change (intended):** a logged-in user without membership
  now gets zero rows for other workspaces' published pages/forms in direct
  table queries; members keep full access including token-gated resources of
  their own workspace (unfiltered membership branch). The schema-scoped spec
  endpoints' page `count` for non-members reflects the same narrowing (0 for
  non-members) — counts of other workspaces were metadata leakage of the same
  class.
- **Known inversion (by design):** a non-member authenticated user sees *fewer*
  published tenant rows than an anonymous visitor. That is the corrected
  semantics: the console is membership-scoped; the public web is not.

## Invariants

- CI-7 preserved: global published+public specs (`tenant_id IS NULL`) readable
  by all authenticated; the separate `global_llm_specs` table is untouched.
- CI-9 preserved: `api_token_required` closure kept on every remaining
  non-membership arm; own members keep unfiltered access.
- Publish-token gate (`enforcePublishTokenGate`) and draft delivery ("Variante
  B") unchanged.

## Verification

- `node --test tests/rbacRework.test.mjs` — 16/16 green (incl. new regression test).
- `tests/coreMigrations.test.mjs` — migration-order contract green (file exists,
  dependency order valid, no dangling references).
- `npm test` — 676/676 green (incl. 14 new visibility-explainer tests and the
  RBAC regression test).
- `npm run build` — succeeds end to end.

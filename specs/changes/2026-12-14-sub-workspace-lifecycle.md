# 2026-12-14 — Sub-Workspace Lifecycle & Organization Onboarding (Chunk 1.6, Phases A–C)

## Summary

Implementation of [`specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md`](../plans/sub-workspace-lifecycle-and-organization-onboarding.md), Phases A–C (DB foundation, core API, console). Phase D (PluraDash plugin UI: invite-flow redesign with the Admin/Team-Mitglied/Benutzer permission selector, role-aware invitation acceptance incl. user-bound sub-workspace provisioning, member-removal content disposition, sub-workspace delete dialogs) shipped in the plugin repo — record: `plugins/pluradash/specs/changes/2026-12-14-sub-workspace-lifecycle-ui.md` (incl. plugin migration `034_organization_invite_role.sql` + downmigration and a repair of the invitation-accept upsert that also lost its `(tenant_id, user_id)` conflict target with 202612010001).

- **Sub-workspace deletion** (not only archival): `delete_sub_tenant()` SQL RPC — single atomic implementation with content disposition `reassign` (default, non-destructive: scoped objects move to workspace root with `--v2` slug-collision handling) vs `delete` (explicit opt-in). Revokes pinned PATs (never re-scopes via the `ON DELETE SET NULL` FK), invalidates registration links (`status='revoked'` — `'expired'` is not writable under the 202612080002 check constraint), removes entry grants, cascades memberships + role policies, writes `sub_tenants_audit`.
- **Implicit user-bound sub-workspaces**: `sub_tenants.kind` (`explicit`/`user_bound`) + `bound_user_id` (check-constrained per kind); `provision_user_bound_sub_tenant()` applies the `<Username>-<Arbeitsbeitsbereichsname>` naming convention (creation-time snapshot, D23/D24). Both new RPCs are **service_role-only** (revoked from `anon`/`authenticated`); `delete_sub_tenant` keys its tenant-admin authority on the explicit `p_actor_user_id` parameter because `current_user_id()` is NULL under service_role.
- **1:1 enforcement (CI-23)**: `tenant_users` trigger restricts `user_bound` memberships to `user_id = bound_user_id` and blocks bindings to non-active (archived) sub-workspaces at the DB layer.
- **Orphaned active-tenant hygiene (CI-25)**: membership removal/deactivation clears `user_profile.active_tenant_id` when no active membership remains.
- **Self-service workspace creation (D26)**: `user_profile.allow_independent_workspace` (default true, per-user super-admin toggle) + `POST /api/tenants/self` with a per-user cap (`system_config` `core.workspace.self_service_max`, default 3; bootstrap workspace excluded). Memberships + built-in role definitions come from the existing/extended AFTER INSERT triggers.
- **Built-in tenant-role seeding fix**: the only pre-existing `AFTER INSERT ON public.tenants` trigger bootstraps the owner membership, not role definitions — every workspace created after `202612080001` (bootstrap of new signups included) had no definitions. New seeding trigger + idempotent backfill close that gap.
- **Bootstrap 42P10 repair**: `ensure_default_tenant_for_user()` / `create_default_tenant_membership()` still carried `ON CONFLICT (tenant_id, user_id)` after `202612010001` dropped that PK — every signup raised 42P10. Re-issued with conflict targets inferring the shipped scope-unique expression index (root-scope row only).
- **Isolation hardening (CI-26)**: `sub_tenants` select narrowed to own sub-workspaces (via `bound_user_id`/membership) + root members; the five bare `is_tenant_member(tenant_id)` select policies (`object_role_policies`, `frontend_publish_tokens`, `tenant_registration_links`, `tenant_role_definitions`, `tenant_custom_field_definitions` select+write) narrowed to root members.
- **Console**: `/onboarding` route (personal-workspace fallback, self-service creation, invite-link entry) with a workspace-resolution guard; super-admin per-user toggle in VerwaltungAccounts. Guard refinement (owner feedback, two rounds): platform roles (super-admin/admin) are **exempt** from the redirect; users with memberships open the last-used workspace (`pickInitialTenantId` prefers the stored active workspace); the automatic redirect fires **only after the server confirms** no active membership (`GET /api/workspace-state` → `hasActiveMembership`) — a client-side resolution artifact can never send a user with a workspace to onboarding; the guard is **self-healing** (anyone on `/onboarding` with a real workspace or platform role is navigated back); resolution **errors** (`loadError`) and server-fetch failures never trigger a redirect.
- **Terminology (owner feedback)**: user-facing surfaces no longer speak of "Sub-Arbeitsbereiche" — per-user areas are **implicit** and shown on the member cards (`RegisterLink.tsx` badges, `EntryGrantsPanel.tsx` grant subject).
- **Registration links copyable anytime (owner decision D30)**: `token_raw` column (service-key-only, `202612140003`) stored alongside the hash; the list route rebuilds the full URL per link; the plugin card shows a copy button on every active link (legacy links show a creation-time-only hint). Overrides show-once/K12 for registration links only.
- **Registration links deletable (owner feedback)**: `DELETE /api/registration-links/:id?purge=true` hard-deletes the link row (irreversible; active links stop immediately; memberships created through the link are unaffected — independent rows; explicit `delete` audit row, the audit table has no FK). Default without `purge` stays revoke. The plugin card adds a trash button with an irreversible-confirm for every link (revoke stays available for active links).
- **Plan correction (§3.6)**: the audit found `pages`/`forms`/`page_schemas`/`products`/`events` evaluate membership via `can_access_owned_row()` (ownership-based), so a sub-tenant member could never read the whole workspace's content there — the real gaps were the five bare-member policies above (all closed). Documented in the isolation migration header.

## Files Added

- `migrations/202612140001_sub_workspace_lifecycle.sql`
- `migrations/202612140002_sub_tenant_isolation_hardening.sql`
- `migrations/202612140003_registration_link_token_display.sql`
- `api/routes/selfWorkspaces.ts`
- `src/pages/Onboarding.tsx`
- `src/services/selfWorkspaceService.ts`
- `tests/subWorkspaceLifecycle.test.mjs`

## Files Changed

- `scripts/lib/migration-order.mjs` — both migrations registered between `202612080006` and the repair tail
- `api/routes/subTenants.ts` — `DELETE /api/sub-tenants/:id` (admin client → `delete_sub_tenant(p_id, p_actor_user_id := verified session, content)`); exported `generateSubTenantSlug`
- `api/routes/tenantRegistration.ts` — per-registration acceptance uses `provision_user_bound_sub_tenant()` (naming convention); inline provisioning + `ensureSubTenantSlug` removed; list route returns `registration_url` per link (raw token via service-key column read, RLS-authoritative metadata read)
- `api/routes/accounts.ts` — `PATCH /api/accounts/:userId/independent-workspace` (super-admin); accounts list carries `allowIndependentWorkspace`
- `api/index.ts` — mounts `selfWorkspacesRoute` at `/api`
- `src/App.tsx` — `/onboarding` route + `WorkspaceOnboardingGuard` (redirect when no active membership resolves)
- `src/services/accountService.ts` — `AccountUser.allowIndependentWorkspace`
- `src/pages/VerwaltungAccounts.tsx` — per-user "Eigenen Arbeitsbereich erstellen erlauben" toggle (super-admin only, expanded detail)
- `src/contexts/ActiveWorkspaceContext.tsx` — `loadError` flag distinguishing "no workspaces" from a failed resolution (guard no longer redirects on fetch errors); refresh errors caught at the call site (no unhandled rejections)
- `specs/plans/README.md` — plan registered (earlier change)

## Impact Analysis

- **Database**: two additive, idempotent migrations; constraint existence guarded via `pg_constraint`; `sub_tenants_audit` is service-key-only (grants revoked from `anon`/`authenticated`). Behavior changes: sub-workspace deletion now possible (API + RPC), RLS select policies narrowed (sub-tenant members lose workspace-wide metadata/enumeration reads — intended hardening), bootstrap upserts repaired (fixes signup breakage), built-in role definitions seeded for all new/existing tenants.
- **Runtime**: no env/vars/binding changes; new routes use existing auth guards; `POST /api/tenants/self` switches the active tenant via the **user** client (SECURITY DEFINER RPC needs the caller's `sub` — admin-client calls would fail, same reason `delete_sub_tenant` takes an explicit actor).
- **API surface**: `DELETE /api/sub-tenants/:id`, `POST /api/tenants/self`, `GET /api/workspace-state`, `PATCH /api/accounts/:userId/independent-workspace` (new); existing routes unchanged except the registration-link acceptance internals.
- **Plugins**: Phase D shipped in the PluraDash repo (own change record + migration `034_organization_invite_role.sql` with downmigration): role-aware invite/acceptance over the core RPCs, member removal with content disposition, delete dialogs. The plugin-side acceptance upsert repair (`onConflict: 'tenant_id,user_id'` → explicit root-row handling) is part of that record. No plugin-facing hook targets were added, so `specs/agents/plugin-hooks.md` is unchanged.

## Gates

- `npm test` — 732 tests pass (incl. 11 new static contract tests in `tests/subWorkspaceLifecycle.test.mjs`, migration-order validation)
- `npm run typecheck` / `typecheck:api` — clean for all touched core files (pre-existing plugin-workspace errors unchanged)
- `npm run build` — succeeds
- Pending (per plan §6/§8): live-DB migration verification, RLS policy matrix and RPC conformance suites against dev (deploy-time); end-to-end smoke test of the three invite roles + sub-workspace deletion.

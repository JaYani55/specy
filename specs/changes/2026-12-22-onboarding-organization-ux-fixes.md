# 2026-12-22 — Onboarding & Organization UX Fixes (User-Testing Round)

## Summary

Fixes from user testing of the onboarding / workspace-activation flows
(owner-reported issues 1–8, 2026-12-21/22):

1. **Stale-claims trap on workspace creation** (`src/pages/Onboarding.tsx`):
   `handleCreate` never forced `refreshSession()` after
   `POST /api/tenants/self` (which switches the active membership
   server-side). The onboarding guard then read the stale (sub-scoped /
   membership-less) token and bounced the user back to `/onboarding` — the
   reported "stuck on onboarding with no way out". Fix: a shared
   `confirmRootScope()` helper forces the re-mint and **verifies the session
   actually left the sub-tenant scope** before navigating; a failed
   verification surfaces an error toast instead of navigating into a
   bounce-back.
2. **Silent failure on personal-workspace open** (`src/pages/Onboarding.tsx`):
   `openPersonalWorkspace` swallowed switch errors ("pre-Chunk-1.7"
   fallback) and navigated regardless — the guard bounced the user back
   silently. Fix: no more swallowing; scope-verified navigation + visible
   error (issue 3: users could only open their own workspace after their
   sub-tenancy was suspended, because only then the stale sub-scoped claim
   disappeared).
3. **Sub-workspace activation feedback** (`src/pages/Onboarding.tsx`): the
   "Externe Zugänge" cards now show an **Aktiv** state (keyed on the
   session's `sub_tenant_id` claim), disable the active card, and re-fetch
   the workspace state after activation.
   ⚠️ The owner's literal expectation — "redirect to the workspace screen
   and off onboarding" — is **not implementable within the shipped model**:
   a sub-tenant-scoped session carries NO `specy-console` audience by design
   (Chunk 1.7 CI-31/CI-42, D34 — "the overview IS the sub-tenant's
   legitimate surface"), so the guard would bounce any console navigation
   straight back. The card now clearly reflects the activated state; if the
   product wants sub-tenant sessions inside the console, that is a spec
   change (audience + membership-scoped console surface), not a UI fix.
4. **Plugin route gating is per-route now** (`src/plugins/loader.ts`):
   `getPluginRoutes`/`getPluginSidebarItems` previously filtered by the
   plugin-level `access.anyRole` blanket gate — PluraDash declares
   `['support', 'super-admin']` (CI-44 strictest-route heuristic), so plain
   `user` accounts lost the `/admin/organization` route entirely and the
   core workspace-switcher "Organisation" link 404'd (issue 4). A route's /
   sidebar item's own `requiredRole` is now the **authoritative** gate
   (ProtectedRoute enforced it at render anyway); the plugin baseline (or
   the D43 operator override) is only the fallback for contributions
   without a declared role. `isPluginAccessible` stays for the plugin
   listing surfaces. `access.claims` matching is unchanged (never relaxed).
   **Follow-up fix (same day):** the first cut used exact any-of role
   matching, which locked super-admins/admins out of `requiredRole:
   'user'` routes — `requiredRole` is a **minimum tier** (the
   `usePermissions().hasRole` hierarchy: user ← staff ← admin ←
   super-admin). The hierarchy now lives in the shared pure module
   `src/plugins/roleHierarchy.ts` (imported by the loader and behavior-
   tested in Node), mirroring `usePermissions` with a sync assertion in
   `tests/pluginRouteRoleGating.test.mjs`.
5. **Personal workspace counts toward the workspace cap**
   (`api/routes/selfWorkspaces.ts`): the cap query excluded
   `default_for_user_id`-marked (bootstrap personal) workspaces, so a user
   ended up with `max + 1` workspaces (issue 6/7). Now ALL self-created
   workspaces with an active admin membership count (default max 3
   includes the personal workspace).
6. **Cap tooltip** (`src/pages/Onboarding.tsx`): the disabled create button
   carries a tooltip — "Du kannst maximal {max} Arbeitsbereiche erstellen."
   (issue 8).

## Plugin-repo changes (NOT part of core — documented in the PluraDash repo)

- `plugins/pluradash/api/index.ts` — `GET /organization/members` resolves
  each member's email via the GoTrue admin API (`admin.auth.admin.getUserById`,
  same pattern as `api/lib/apiTokens.ts`); emails live in `auth.users` and
  are unreachable through PostgREST embeds (issue 6).
- `plugins/pluradash/src/services/organizationService.ts` — `OrganizationMember.email`.
- `plugins/pluradash/src/pages/OrganizationPage.tsx` — member cards show the
  email (issue 6); `WorkspaceOnboardingCard` mounted (issue 5).
- `plugins/pluradash/src/components/organization/WorkspaceOnboardingCard.tsx`
  (new) — integrated onboarding options on `/admin/organization`: external
  accesses activation + own-workspace creation with the cap tooltip
  (issue 5), reusing the core `selfWorkspaceService` (established plugin→core
  service import practice, e.g. `tenantService`).

## Files Added

- `plugins/pluradash/src/components/organization/WorkspaceOnboardingCard.tsx` (plugin repo)
- `src/plugins/roleHierarchy.ts` — pure minimum-tier role hierarchy shared
  by the plugin loader (and importable by Node tests).
- `tests/pluginRouteRoleGating.test.mjs` — static wiring contract for the
  per-route gating change (source-level: loader.ts's import graph pulls
  plugin `.tsx` via `registry.ts`, which the Node runner cannot parse)
  plus behavior tests over `roleHierarchy.ts` and a
  loader↔usePermissions sync assertion.

## Files Changed

- `src/pages/Onboarding.tsx` — scope-verified navigation (create / personal
  open), activation feedback + active state, cap tooltip.
- `src/plugins/loader.ts` — per-route/per-item role resolution (via
  `roleHierarchy.ts`).
- `api/routes/selfWorkspaces.ts` — cap counts the personal workspace.
- `tests/frontendBundleBudget.test.mjs` — total-JS budget ratcheted
  3,700,000 → 3,710,000 (measured +~4 KB from this feature set; chunk-level
  budgets unchanged).
- `plugins/pluradash/api/index.ts`, `.../services/organizationService.ts`,
  `.../pages/OrganizationPage.tsx` (plugin repo).

## Impact Analysis

- **Database**: none.
- **Runtime**: frontend flow fixes; one API behavior change (workspace cap
  counting — strictly tighter, no new access); loader gating is strictly
  WIDER only for plugin routes that explicitly declare a role weaker than
  the plugin baseline (declared intent wins; ProtectedRoute still enforces).
- **API surface**: `/api/workspace-state` `createdWorkspaces` now includes
  the personal workspace (consumers: onboarding screen + plugin org card).
  Plugin route `GET /organization/members` gains an optional `email` field
  per member.
- **Core vs. plugin boundary**: loader change is core-owned (route gating
  semantics); the org-page integrations are plugin-repo changes consuming
  only documented core services — no new hook targets, no registry/lint
  impact.

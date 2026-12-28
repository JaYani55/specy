# Sub-Tenancy Rework 2 — Sub-Tenants as SSO-Only Identities

> **Status:** Implemented (core + PluraDash plugin, dev) 2026-12-16 — implementation
> record: [`../changes/2026-12-16-sub-tenancy-rework-2-sso-identity.md`](../changes/2026-12-16-sub-tenancy-rework-2-sso-identity.md).
> Remaining: live-DB migration verification + claim/RLS fixtures at deploy time (§5).
> **Date:** 2026-12-16 (rev. 3 — review hardening: pair-switching RPC, scope-keyed
> Persona-1 acceptance, cross-tenant card surface, onboarding audience exemptions,
> fixed-mode link constraint, switcher discovery link)
> **Position:** **Chunk 1.7** — corrects the identity posture established in Chunk 1
> ([`rbac-rework.md`](rbac-rework.md)) and Chunks 1.5/1.6
> ([`tenant-roles-and-self-service-registration.md`](tenant-roles-and-self-service-registration.md),
> [`sub-workspace-lifecycle-and-organization-onboarding.md`](sub-workspace-lifecycle-and-organization-onboarding.md)).
> The **data-isolation and lifecycle machinery of those chunks stays valid**; only the
> *surface posture* of sub-tenant-scoped identities changes.

---

## 0. The Wrong Assumption

Chunks 1–1.6 modeled a sub-tenant as a **workspace-internal content scope with reduced
console participation**: a "Benutzer" invite level, entry grants as an in-console sharing
channel, an onboarding path, optional self-service workspace creation — in short, a
*restricted console user*.

**That model is wrong.** The actual requirement:

> A sub-tenant is not a (restricted) user *of the workspace console*. It is an
> **identity of the workspace that exists solely so external applications can
> authenticate against Specy as an SSO server** — and, on that identity's behalf, call
> the Specy APIs the workspace explicitly granted access to.

Concretely, what a sub-tenant must get:

1. An auth account that can **authenticate** (Supabase Auth is the ecosystem's single
   OAuth 2.1 authorization server — see
   [`../agents/oauth-unified-authentication.md`](../agents/oauth-unified-authentication.md)).
2. A token that says **"I am a user of workspace X, scoped to sub-tenant Y"**
   (`tenant_id` + `sub_tenant_id` exact-pair claims — already shipped in hook v2).
3. Data access **only** through the token against Specy APIs, only for content the
   workspace granted via entry grants — exactly what the shipped
   `has_entry_grant(...)` RLS arms and the `get_object` / `list_objects_for_caller`
   projections already provide.

What a sub-tenant must **never** get: workspace **content** access. The console SPA
shows them only the workspace-overview/onboarding screen (§2.4) — never content routes.

## 1. What Stays (already correct, no rework)

| Piece | Why it survives untouched |
|---|---|
| `sub_tenants` + `tenant_users.sub_tenant_id`, exact-pair RLS (`current_sub_tenant_id()`) | The data isolation model was right — only the intended *consumer* was wrong. The consumer is the external app calling Specy APIs, and it is served by the same RLS. |
| Entry grants (`entry_access_grants`, `grantee_kind = 'sub_tenant'`) | The sole data-sharing channel from workspace → sub-tenant; now explicitly framed as "what the external app may read through the token". |
| `get_object` / `list_objects_for_caller` / projected reads | The API path external apps use; unchanged. |
| Sub-workspace lifecycle (Chunk 1.6): `provision_user_bound_sub_tenant()`, `delete_sub_tenant()` (reassign/delete, PAT revocation, link invalidation, audit) | Lifecycle is orthogonal to surface posture; stays as planned. |
| Registration links (per-registration → `user_bound` sub-workspace) | Remain the bulk provisioning path for external identities; gain a permission-level selector (§2.2). |
| PAT pinning (`pinned_sub_tenant_id` + mint intents) | Automation on behalf of a sub-tenant identity; unchanged. |
| Isolation hardening (`202612140002`): member-read arms on pages/forms/schemas/products narrowed to root members; `sub_tenants` own-row read | Defense in depth — these policies remain the API-layer backstop behind the console gating. |
| `tenant_id`/`sub_tenant_id` claim contract, active-tenant switching | Sub-tenant claims come from the active membership; switching to an own workspace (if enabled) already re-mints correctly. |
| Self-service workspace creation (`POST /api/tenants/self`, `allow_independent_workspace`, cap) | Becomes the *creation* arm of the sub-tenant onboarding screen (§2.4); mechanics unchanged. |

## 2. Target Model

### 2.1 Identity posture

- A sub-tenant-scoped session is an **SSO identity, not a workspace-content session**.
  Its token carries `tenant_id`, `sub_tenant_id`, `tenant_roles`, `is_tenant_admin = false`,
  and the audiences `specy-customer-app` (+ `specy-objects-do` per object entitlement) —
  but **not** `specy-console`.
- Today hook v2 grants `specy-console` to **every** non-agent identity
  (`202612010002`/hotfix `202612060001`: `IF NOT agent_flag THEN … 'specy-console'`).
  This is the single enforcement point to change.

### 2.2 Registration-link permission levels (Chunk 1.6 parity)

Chunk 1.6 gives the **invite flow** a three-level selector (Admin / Team-Mitglied /
Benutzer). Registration links today stamp only a `tenant_roles` array plus either a
fixed `sub_tenant_id` or per-registration provisioning — with no level semantics.
**Links gain the same selector** so the link creator decides at creation time what the
accepted account becomes:

| Link level (UI) | Acceptance produces |
|---|---|
| **Benutzer** (default) | Membership scoped to a **newly provisioned `user_bound` sub-workspace** (`provision_user_bound_sub_tenant()`), `is_tenant_admin = false` → SSO identity of the workspace |
| **Team-Mitglied** | Membership at **workspace root scope** (`sub_tenant_id NULL`), `is_tenant_admin = false` → workspace access (staff tier) |
| (Admin — optional, open item §7) | Root membership with `is_tenant_admin = true`; deliberately **not** offered on links by default (a shareable link conferring admin is an escalation surface; the invite flow covers admin provisioning) |

Semantics:

- `member_level` is a **new column** on `tenant_registration_links`
  (`text not null default 'benutzer'`, check `in ('benutzer','team')`). Acceptance
  branches on it: `benutzer` keeps today's per-registration flow;
  `team` skips sub-workspace provisioning and inserts the root membership
  (stamping the link's `tenant_roles` as today).
- The link's `tenant_roles` array keeps its existing meaning and composes with the
  level: it defines **what the identity may do** (external-app roles via SSO, or
  staff roles inside the workspace), while the level defines **where the membership
  lives**. A `benutzer` link with roles stamps roles onto the sub-tenant-scoped
  membership (consumed by external apps); a `team` link with roles stamps staff roles.
- Fixed-mode links (`sub_tenant_id` set) keep binding to that sub-workspace; the level
  is forced to `benutzer`: the DB gains `CHECK (sub_tenant_id IS NULL OR member_level
  = 'benutzer')` on `tenant_registration_links`, and link create/patch rejects
  `memberLevel = 'team'` when `subTenantId` is set (400) — a fixed sub-tenant link can
  never confer workspace access.
- **Persona-1 duplicate check keys on the target scope, not `tenant_id` alone:**
  Chunk 1.5's Persona 1 rule short-circuits acceptance for callers already active in
  `tenant_id`. Keyed on tenant alone, an existing `benutzer`-scoped membership would
  swallow a `team`-level acceptance (returning the sub-tenant row instead of creating
  the root membership — contradicting §2.4's mint-time shadowing note). The check in
  `api/routes/tenantRegistration.ts` therefore targets the exact scope the link would
  create: `sub_tenant_id IS NULL` for `team` links; the provisioned `user_bound` or
  matching fixed `sub_tenant_id` for `benutzer` links.
- Plugin-side link-creation UI gains the level selector; validation mirrors the invite
  flow's copy ("Benutzer = Zugang für externe Anwendungen, Team-Mitglied =
  Arbeitsbereich-Zugang").

### 2.3 Claim semantics: `user_roles` vs `tenant_roles` (strict separation)

The two role systems answer different questions and must never be conflated:

| | `user_roles` (JWT, global) | `tenant_roles` (JWT, workspace-scoped) |
|---|---|---|
| Source | `user_roles` / `roles` platform tables | `tenant_users.tenant_roles` of the **active** membership, validated against per-tenant `tenant_role_definitions` |
| Scope | Account-level, cross-workspace | Membership-level, one workspace |
| Governs | **Platform feature access**: which console features/admin surfaces the account may use (`user`/`admin`/`super-admin`/`support`) | **Workspace management** (staff operations inside the workspace, `object_role_policies`) **and external-app entitlements via SSO** (the roles an external application reads from the token to make its own authorization decisions) |
| Grants workspace content? | **Never** (post hard-tenancy cutover: content access flows through membership only) | **Never by itself** — content flows through membership + RLS; roles only refine behavior within it |
| Grants platform features? | Yes — that is its sole purpose | **Never**: a tenant role cannot unlock console features, bypass audience gates, or elevate platform privileges |

Invariants (new, enforce in tests):

- **CI-33:** `tenant_roles` must never be consulted by platform-feature gating
  (`requireAnyJwtRole`, audience guards, admin-route checks read `user_roles` only).
- **CI-34:** `user_roles` must never be consulted by workspace content RLS (already
  true after the 202612010007 cutover — regression-locked here).
- **CI-35:** External applications consuming Specy SSO read `tenant_roles` +
  `token_audiences` for authorization; they must ignore `user_roles` (documented in
  the OAuth integration guide §7 open item). Specy itself treats them as
  platform-feature claims only.

This separation is what makes Specy usable as an SSO server without coupling external
apps to the platform's privilege model: an external app can act on
`tenant_roles: ['editor']` inside its own domain without that meaning anything for the
Specy console, and vice versa — a `super-admin`'s token still gates workspace content
exclusively through memberships.

### 2.4 Console gating: the sub-tenant workspace overview (rev. 2)

The Chunk 1.6 rule stands: no account is ever workspace-less (the profile bootstrap
always creates a personal workspace; registration acceptance inserts `user_profile` →
bootstrap fires). But a **sub-tenant-only account** — memberships only in sub-tenant
scopes, no root membership anywhere — has no *console* workspace. For these sessions:

- The SPA renders the **`/onboarding` screen in its "workspace overview" variant**
  instead of the app shell — no content routes mount:
  1. **Overview of the sub-tenant workspaces the account is a member of** (read-only
     cards: workspace name, sub-workspace name, member since). Selecting one calls the
     new `switch_active_membership(p_tenant_id, p_sub_tenant_id)` (Phase A item 3),
     which sets **both** `user_profile.active_tenant_id` and
     `user_profile.active_sub_tenant_id` in one transaction — writing only the
     sub-tenant pointer would fail whenever `active_tenant_id` still points at the
     personal or another customer workspace, because the hook resolves the tenant
     first and would not find that sub-workspace inside the wrong tenant. Switching
     to any root workspace resets `active_sub_tenant_id = NULL`. No console content
     ever shows.
  2. **"Eigenen Arbeitsbereich erstellen"** → `POST /api/tenants/self`: creates a
     **fully independent workspace** (`tenants` row, `created_by` = caller) of which
     the account is **admin** — with **no association to any sub-tenant workspace**
     (not a child scope, no entry grants inherited, no shared content). The account
     switches to it (root membership ⇒ console access for that own workspace).
     Gated by the existing super-admin flag `user_profile.allow_independent_workspace`
     and the `core.workspace.self_service_max` cap; hidden with a hint when off.
  3. **"Zum persönlichen Arbeitsbereich wechseln"** — the bootstrapped personal
     workspace is the always-available root-scope fallback (switch + `refreshSession()`).
- Gating rule: **keyed on the active membership's scope, never on the account.** An
  account that *also* holds a root membership (team/admin elsewhere, personal
  workspace) uses the normal console; the switcher lists root memberships only
  (§2.4a). When the active membership is sub-tenant-scoped, the overview screen shows.
- **Cross-tenant card visibility:** the Chunk 1.6 `sub_tenants` RLS narrowing
  (`id = current_sub_tenant_id() OR bound_user_id = current_user_id()`) hides an
  **explicit** sub-workspace (`bound_user_id NULL`) in workspace B while workspace A
  is active — direct table queries cannot populate the cards across tenants. The
  overview therefore reads from a dedicated membership-list surface (Phase B item 8:
  SECURITY DEFINER RPC `list_my_sub_tenant_memberships()`, served through
  `GET /api/auth/workspace-state`), resolving by `current_user_id()` against
  `tenant_users` and returning `(tenant_id, tenant_name, sub_tenant_id,
  sub_tenant_name, created_at)` for every active sub-tenant membership.
- **Mint-time shadowing note (from live-token inspection):** hook v2 resolves the
  active membership with `order by tu.sub_tenant_id nulls first limit 1` — within one
  tenant, a root membership always shadows a sub-tenant membership at mint time.
  Consequences: a `team`-level acceptance in the same tenant as an existing
  `benutzer` membership yields root-scope tokens (expected; the Persona-1 fix in
  §2.2 makes that transition actually creatable); a `benutzer`-only account yields
  sub-tenant tokens (target state). Selecting a different sub-workspace in the
  overview re-mints via the recorded `(active_tenant_id, active_sub_tenant_id)` pair
  (Phase A item 3).

#### 2.4a Workspace switcher

- Lists only **root** memberships (personal workspace, own created workspaces, team
  memberships). Sub-tenant-scoped memberships appear exclusively in the overview
  screen's sub-tenant cards — they are never presented as switchable console
  workspaces.
- **Discovery from root sessions:** a user currently in their personal workspace (root
  scope) holds sub-tenant memberships the switcher does not list, and `/onboarding`
  only triggers when the *active* membership is sub-tenant-scoped — without extra
  navigation they could never reach their sub-workspaces again. The switcher gains a
  secondary **"Externe Zugänge"** footer link to `/onboarding`, shown whenever the
  account holds at least one sub-tenant membership (surfaced from the same
  workspace-state payload).
- **Plugin surfaces follow the resolver block:** plugin routes/sidebar mount below the
  app shell, so a sub-tenant-scoped session (overview screen instead of shell) renders
  **no plugin content at all** — no extra per-plugin check needed for the sub-tenant
  case. The `user_roles` gating *within* root sessions is a separate defect, recorded
  below (§2.6, CI-44).

### 2.5 External-app flow (no new machinery)

```
External app (OAuth client of Supabase Auth)
   │  Authorization Code + PKCE
   ▼
Sub-tenant user authenticates at Supabase Auth (one identity for all services)
   │  hook v2 mints claims:
   │    tenant_id = <workspace>, sub_tenant_id = <sub-tenant>,
   │    tenant_roles = <membership roles>,          ← SSO payload for the external app
   │    token_audiences = [specy-customer-app, specy-objects-do]   ← NO specy-console
   ▼
External app validates the JWT (JWKS) and calls Specy APIs with it
   │  RLS: exact-pair + has_entry_grant arms
   ▼
Only granted content is returned
```

Every component of this diagram ships today; the rework only removes the console
audience, adds the level selector, and adds the overview-screen gating.

### 2.6 Diagnosis: PluraDash `user_roles` gating incoherence (found during review)

A test account holding only `user_roles: ["user"]` sees the PluraDash plugin in the
sidebar, while its support-only pages fail at data-load time. Root cause (plugin
workspace, not core):

- `plugins/pluradash/src/index.tsx` declares `access.anyRole: ['user', 'staff',
  'admin', 'support', 'super-admin']` — widened on 2026-08-06 (commit `e70acbe`, the
  organization-management feature) from the original `['support', 'super-admin']`,
  with the comment "Organization/workspace administration is available to
  authenticated application users. Sensitive PluraDash APIs keep their own role and
  tenant checks on the Worker." This was intended for the **org/workspace admin
  surfaces** but was applied at **plugin granularity**, so the whole plugin (including
  support-only surfaces) renders for every authenticated account.
- The plugin API mirrors the split: 29 routes gate
  `requireAnyJwtRole(c, ['support', 'super-admin'])` (support surfaces), 13 gate
  `['user', 'admin', 'super-admin']` (org surfaces). Hence the observed state:
  sidebar visible, data broken — the frontend gate and the API gates disagree.

**Consequence for this rework:** the frontend `access.anyRole` is the single
plugin-granularity gate (`isPluginAccessible` in `src/plugins/loader.ts`); per-route
Worker gates cannot hide sidebar entries. The fix belongs to the plugin repo (K19):
narrow `anyRole` back to what the *worst* route requires, or split the plugin into
support-only and org surfaces with separate `access` blocks. Recorded as CI-44 and
Phase D item; **this rework must not ship while support surfaces are visible to plain
users** — the same `user_roles` claim CI-33 assigns to platform-feature gating is the
one being mis-declared here.

### 2.7 Super-admin-managed plugin role visibility ( `/plugins` )

The CI-44 defect also motivates the *control* surface: today the roles that admit a
plugin (and make it visible at all) are hard-coded in each plugin's `access.anyRole`
declaration — a platform operator cannot change them without editing plugin source.
Specy as the plugin **provider** owns the visibility slot (EUPL provider/implementation
split), so the operator gets a core-managed override:

- **Storage:** new nullable column `public.plugins.required_roles text[]` —
  `NULL` = use the plugin's declared `access.anyRole` (baseline, unchanged behavior);
  `{}` (empty array) = visible to **every** authenticated account (no role
  requirement); non-empty = **any-of** match against the JWT `user_roles`. The column
  stores role *names* exactly as they appear in the `user_roles` claim.
- **Who may set it:** **super-admin only** — UI (`Plugins.tsx` visibility editor) and
  API route (`requireAnyJwtRole(c, ['super-admin'])`) both gate on the claim. Note:
  the existing `admin_update_plugins` RLS policy admits `admin` too; because
  super-admin sessions also connect as the `authenticated` PostgREST role, Postgres
  column grants cannot distinguish them — enforcement is therefore claim-based at the
  route (same trust model as every other super-admin surface, e.g. managed_secrets).
  The route writes **only** `required_roles`.
- **Resolution semantics:** `isPluginAccessible(plugin, userRoles, tokenClaims,
  requiredRolesOverride)` — a non-null override **replaces** `access.anyRole`
  (not intersected: the operator's explicit choice wins); `access.claims` (claim
  matching) stays plugin-declared and unaffected. The SPA receives the override map
  through the existing plugin registry surface (`GET /api/plugins` gains
  `required_roles`) and passes it to `getPluginRoutes`/`getPluginSidebarTree`.
- **UI (German, K22):** per-plugin "Sichtbare Rollen" editor on the Plugins page,
  rendered and editable only for super-admins; shows the plugin-declared baseline as
  read-only hint; **warns** when the selected override admits roles that the plugin's
  routes' Worker gates reject (the CI-44 lesson — visible-but-broken must not be
  reproducible by misconfiguration).
- **Boundary:** the override governs *visibility/gating only* — route Worker gates,
  RLS and hooks remain untouched (a plugin whose every surface is staff-gated can be
  hidden from users, never unlocked for them). Plugin-repo `access.anyRole` stays the
  shipped baseline for self-hosters who never touch the override.

## 3. Implementation Plan

### Phase A — DB (migrations `2026MMDD0001_sub_tenant_sso_audiences.sql`, `…0002_registration_link_levels.sql`)
1. Re-issue the hook body (canonical pattern: supersede
   `202612060001_custom_access_token_hook_v2_hotfix.sql`): when the emitted membership
   is sub-tenant-scoped (`v_sub_tenant_id IS NOT NULL`), **skip** `specy-console`; keep
   `specy-customer-app` / `specy-objects-do` unchanged. No claim *shape* changes.
   **Placement (review point 4):** the strip applies **after both resolution paths** —
   the normal active-membership resolution *and* the `api_token_mint_intents`
   consumption — so a pinned PAT whose intent carries no sub-tenant scope cannot
   smuggle `specy-console` onto a sub-tenant token. The audiences/narrowing code must
   therefore run on the final resolved pair, not per resolution branch (add a
   regression test for the pinned-PAT-over-sub-tenant fixture).


2. Legacy-token note: tokens minted before the cutover still carry `specy-console`
   with sub-tenant claims; the console guard keys on the **`sub_tenant_id` claim**
   (authoritative), audiences are the fast path (same tolerance pattern as the RBAC
   rework's `legacyClaims` cutoff).
3. **Pair-switching RPC:** extend/replace `switch_active_tenant` with
   `switch_active_membership(p_tenant_id uuid, p_sub_tenant_id uuid DEFAULT NULL)` —
   sets `active_tenant_id` **and** `active_sub_tenant_id` atomically; any root target
   (or a tenant-level switch without a sub-workspace) resets `active_sub_tenant_id =
   NULL`. The `user_profile` guard trigger validates the **pair** together against
   `tenant_users` (`sub_tenant_id IS NOT DISTINCT FROM active_sub_tenant_id`, plus the
   existing active-membership/liveness checks), and Chunk 1.6's membership-removal
   trigger also nulls `active_sub_tenant_id` when the corresponding sub-tenant
   membership ends. The hook's fallback/switch resolution consumes the recorded pair
   (sub-tenant preference wins when membership-backed) — additive; root-only users
   unaffected.
4. `tenant_registration_links.member_level` column + check, plus the fixed-mode
   constraint `CHECK (sub_tenant_id IS NULL OR member_level = 'benutzer')`; acceptance
   branching (route-level; no new RPC — `provision_user_bound_sub_tenant()` stays the
   `benutzer` path, `team` inserts the root membership directly with the existing
   insert-only semantics).
5. **Cross-tenant card surface:** `list_my_sub_tenant_memberships()` — SECURITY
   DEFINER RPC returning every active sub-tenant membership of `current_user_id()`
   (`tenant_id`, tenant name, `sub_tenant_id`, sub-workspace name, `created_at`),
   `authenticated`-callable, read-only; RLS-independent by design because Chunk 1.6
   narrowed `sub_tenants` SELECT to the current scope/`bound_user_id` and cannot
   express cross-tenant explicit rows.
6. **`switch_active_tenant(uuid)` survives as a thin wrapper:** re-issue it as SQL
   calling `switch_active_membership(p_tenant_id, NULL)` — existing callers (K13/P5
   acceptance pointer, Chunk 1.6 flows, `POST /api/tenants/self`, plugin code) and
   test suites keep working without signature breakage; keep the existing
   `GRANT EXECUTE TO authenticated` / `REVOKE FROM anon, public` posture verbatim.
7. **Plugin visibility column (§2.7):**
   `alter table public.plugins add column if not exists required_roles text[] null`
   + check (no null/empty-string elements). Additive; `NULL` default = plugin-declared
   baseline (`access.anyRole`), zero behavior change on install.
8. No changes to `tenant_role_definitions`, validation triggers, or entry grants.

### Phase B — Core API

6. `api/routes/tenantRegistration.ts`: link create/patch accepts `memberLevel`
   (`'benutzer' | 'team'`), validated; `team` + `subTenantId` → 400 (mirrors the DB
   check); acceptance branches per §2.2 with the **scope-keyed Persona-1 check**
   (`sub_tenant_id IS NULL` for `team`, matching sub-workspace scope for
   `benutzer`); audit rows record the level.

   **Implementation notes (runtime tripwires, verified against the current code):**

   a. **Per-registration `benutzer` duplicate check (Persona 1):** the target
      sub-workspace does not exist before acceptance, so the scope check cannot match
      on an id. Before calling `provision_user_bound_sub_tenant()`, query for an
      existing **active** sub-tenant membership of the caller in `link.tenant_id`
      (join `sub_tenants` for `kind = 'user_bound'`, `status = 'active'`). If found:
      **do not provision** — idempotently `switch_active_membership(tenant,
      existing sub_tenant_id)` and return the existing membership, so repeated link
      clicks never spawn duplicate `user_bound` sub-workspaces (provisioning is
      creation-time-snapshotted and 1:1-bound per CI-23; duplicates cannot be merged
      away later).

   b. **The current Persona-1 query is itself broken for two memberships:** it does
      `.eq('tenant_id', …).eq('user_id', …).maybeSingle()` — once an account holds a
      root **and** a sub-tenant membership in one tenant (exactly the CI-39 target
      state), `.maybeSingle()` errors/short-circuits on multiple rows, and the check
      keys on tenant alone. The rework must query per target scope (`.is('sub_tenant_id', null)`
      for `team`; the existing-membership lookup from note (a) for `benutzer`) and
      handle both rows existing.

   c. **`tenant_users` uniqueness — verified, no action needed:**
      `202612010001_tenant_scope_foundation.sql` drops the legacy
      `tenant_users_tenant_id_user_id_key` and creates
      `ux_tenant_users_scope_member` on
      `(tenant_id, user_id, coalesce(sub_tenant_id,
      '00000000-0000-0000-0000-000000000000'::uuid))`. A `benutzer` membership and a
      `team` (NULL-scope) membership in the same tenant therefore coexist without a
      23505 — CI-39 is schema-supported as-is. Add a regression test locking this
      (insert both rows, expect success; identical pair → 23505) so a future
      migration cannot silently regress to `(tenant_id, user_id)`.
7. `api/routes/tenantRegistration.ts` acceptance + `api/lib/auth.ts`:
   `isSubTenantScopedSession(session)` (`subTenantId != null`) for the console gating;
   document that platform-feature guards read `user_roles` only (CI-33) and workspace
   content never consults it (CI-34).
8. **`GET /api/auth/workspace-state` extension:** serves
   `list_my_sub_tenant_memberships()` (Phase A item 5) as `subTenantMemberships[]` and
   a derived `hasSubTenantMemberships` flag for the switcher footer. **Audience
   exemptions (review point 4):** `/api/auth/workspace-state`, `/api/tenants/self` and
   the `switch_active_membership` route must **not** require `specy-console` — they
   are the onboarding surface's own plumbing; sub-tenant-scoped sessions (`token_audiences`
   without `specy-console`) must load and act on `/onboarding` without 401/403.
   Console content routes keep their existing guards.

9. **Plugin visibility surface (§2.7):** `GET /api/plugins` (registry read) gains
   `required_roles` in its payload; new
   `PATCH /api/plugins/:id/visibility` body `{ requiredRoles: string[] | null }` —
   `requireAnyJwtRole(c, ['super-admin'])`, writes **only** `plugins.required_roles`
   via the admin client; `null` resets to the plugin-declared baseline. Validation:
   non-empty strings, no duplicates; warn-level response field when the set admits
   roles that declared plugin routes reject (CI-44 coherence hint, UI surfaces it).

### Phase C — Console (core SPA)

9. Workspace resolver + `AuthContext` guard order: no tenant claims →
   `/onboarding` (claim-less variant); sub-tenant-scoped active membership →
   **workspace-overview variant** of `/onboarding` (sub-tenant cards + create-own +
   personal-workspace switch, German only, K22); else → app.
10. Overview screen: sub-workspace cards call `switch_active_membership(tenant,
   subTenant)` (Phase A item 3 — pair switch) + forced `refreshSession()`; creation
   arm reuses the shipped self-service flow; personal-workspace switch uses the same
   RPC with `NULL` sub-tenant; no navigation beyond the three arms. Cards populate
   from the workspace-state `subTenantMemberships[]` payload (works cross-tenant, §2.4).
11. Switcher: root memberships only (§2.4a) + **"Externe Zugänge"** footer link to
   `/onboarding` when `hasSubTenantMemberships` is true.
12. `VerwaltungAccounts.tsx`: unchanged (flag already shipped in Chunk 1.6 Phase C).
13. **Plugins page visibility editor (§2.7):** per-plugin "Sichtbare Rollen" on
    `Plugins.tsx` — rendered/editable only when `hasRole('super-admin')`; baseline
    `access.anyRole` shown as read-only hint; empty-selection help text ("leer = für
    alle angemeldeten Konten sichtbar"); save → `PATCH /api/plugins/:id/visibility`,
    reset → `null`. Loader changes: `isPluginAccessible` gains the override parameter
    (non-null override **replaces** `anyRole`); `App.tsx`/`AppSidebar` pass the
    override map from the plugin registry payload; coherence warning rendered when
    the override admits roles the plugin's own routes reject.

### Phase D — Plugin workstream (PluraDash repo — separate change records, K19)

13. Registration-links card: level selector (Benutzer / Team-Mitglied) with plain-copy
    semantics; per-link level shown in the list. Invite-flow levels unchanged.
14. Organization copy: "Benutzer" = Zugang für externe Anwendungen (SSO); no other
    lifecycle UI changes (Chunk 1.6 Phase D stands).
15. **`user_roles` gating repair (CI-44, §2.6 diagnosis):** narrow PluraDash's
    `access.anyRole` back to the strictest route requirement (today `['support',
    'super-admin']` covers 29 routes) or split support-only and org surfaces into
    separately-gated `access` blocks/sections, so plain `user` accounts no longer see
    broken support pages in the sidebar. Aligned with the org surfaces' own Worker
    gates (`['user', 'admin', 'super-admin']`). Plugin-repo change record required.

## 4. Compatibility Invariants

| # | Invariant | Handling |
|---|---|---|
| CI-27 | A token minted for a sub-tenant-scoped membership **never** carries `specy-console` | Hook body change (Phase A item 1); console guard additionally keys on the `sub_tenant_id` claim (legacy tolerance) |
| CI-28 | The data-isolation contract is unchanged: exact-pair RLS, entry grants as the only data channel, projected object reads | No RLS/policy/RPC changes; Chunk 1.5/1.6 policy-matrix tests keep passing byte-identically |
| CI-29 | A sub-tenant identity can always *authenticate*; losing the membership only ends *data access* | Removal → no tenant claims (CI-6 path): external apps fail closed; account, personal workspace and SSO capability survive (K18/CI-20 line) |
| CI-30 | Existing sub-workspaces (both kinds), registration links, entry grants, PAT pins and the lifecycle RPC surface keep working byte-identically | Additive migrations; `member_level` defaults to `'benutzer'` = today's behavior; fixed-mode links untouched |
| CI-31 | Console gating keys on the **active membership scope**, never on the account | Root membership ⇒ console (as before); overview screen only while the active membership is sub-tenant-scoped |
| CI-32 | The standard `aud` claim stays `"authenticated"` (K2) | Hook change confined to the `token_audiences` computation |
| CI-33 | Platform-feature gating reads `user_roles` **only** — never `tenant_roles` | Guard audit + static test (`tenantRoles` absent from `requireAnyJwtRole`/audience/admin guards) |
| CI-34 | Workspace content access never consults `user_roles` | Regression-lock the 202612010007 helper semantics (no platform-role arms) |
| CI-35 | External-app authorization relies on `tenant_roles` + `token_audiences` only | OAuth guide documents the contract; `user_roles` explicitly excluded |
| CI-36 | Link-created accounts always retain the bootstrap personal workspace and the two fallback arms (switch personal / create own) | Overview screen always offers both; creation gated by flag + cap (D26) |
| CI-37 | A workspace created via the overview screen is **independent** — no `sub_tenants` row, no parent association, no inherited grants | `POST /api/tenants/self` inserts into `tenants` only; test asserts no `sub_tenants`/`entry_access_grants` linkage |
| CI-38 | Workspace switching always moves the **full pair**: `(active_tenant_id, active_sub_tenant_id)` is set atomically by `switch_active_membership`, root targets reset the sub-tenant pointer, and the guard trigger validates the pair against `tenant_users` together | New RPC + guard-trigger rework (Phase A item 3); test asserts no state where the pair resolves into different tenants |
| CI-39 | Link acceptance duplicates are keyed on the **target scope**, never `tenant_id` alone | Persona-1 check rework (Phase B item 6); regression: `benutzer` member accepting a `team` link in the same tenant gains a root membership, not a short-circuit |
| CI-40 | The overview cards list **all** active sub-tenant memberships of the account, cross-tenant and including `explicit` sub-workspaces | `list_my_sub_tenant_memberships()` SECURITY DEFINER RPC (Phase A item 5) — RLS narrowing on `sub_tenants` stays intact (no table-policy change) |
| CI-41 | Onboarding plumbing is audience-neutral: `/api/auth/workspace-state`, `/api/tenants/self` and `switch_active_membership` require **no** `specy-console` | Route-guard exemption (Phase B item 8); sub-tenant-scoped session must complete the overview loop without 401/403 |
| CI-42 | A sub-tenant-scoped token can never be minted with `specy-console` — through normal resolution **or** a pinned-PAT mint intent | Hook strips the audience after both resolution paths (Phase A item 1); pinned-PAT-over-sub-tenant regression fixture |
| CI-43 | A fixed-mode registration link is always `benutzer` | DB `CHECK (sub_tenant_id IS NULL OR member_level = 'benutzer')` + API 400 (Phase A item 4 / B item 6) |
| CI-44 | Plugin frontend gating is coherent: `access.anyRole` never admits a role that a plugin route's Worker gate would reject — sidebar visibility ⇒ functional surface | PluraDash `anyRole` narrowed/split (Phase D item 15); core `isPluginAccessible` stays the single plugin-granularity gate (no per-route hiding); regression test comparing plugin route `requiredRole`/API role sets against `anyRole` |
| CI-45 | Plugin visibility override is **super-admin-only** and governs visibility, never unlocks | `PATCH /api/plugins/:id/visibility` gated `['super-admin']` (Phase B item 9); RLS untouched (route-claim enforcement — column grants cannot distinguish super-admin sessions under `authenticated`); override **replaces** `anyRole` when non-null, `NULL` = baseline, `{}` = all authenticated; route Worker gates/RLS/hooks unchanged; static test: no non-super-admin path writes `required_roles` |

## 5. Test & Quality Plan

- **Migrations:** idempotency (double-run), `MIGRATION_ORDER_CORE` registration
  (`tests/coreMigrations.test.mjs`), DB snapshot before the hook re-issue.
- **Hook fixtures:** sub-tenant membership → `specy-customer-app`, not
  `specy-console`; root membership → `specy-console`; agent → unchanged; pinned PAT
  intents cannot re-add `specy-console`; sub-tenant preference honored when
  membership-backed, ignored when not.
- **Claim separation (CI-33/34):** static scan — no platform guard reads
  `tenant_roles`; no content RLS helper reads `user_roles`; fixtures where
  `tenant_roles: ['tenant-admin'-like names]`/`user_roles: ['admin']` grant nothing
  cross-boundary.
- **Link levels:** `benutzer` link → `user_bound` sub-workspace + stamped roles
  (today's flow); `team` link → root membership, `is_tenant_admin = false`, stamped
  staff roles; unknown-role links still 400; audit records level; fixed-mode links
  ignore level; legacy links (no column value) behave as `benutzer`.
- **Persona-1 idempotency & schema lock:** repeated `benutzer` link acceptance by the
  same user → no second `user_bound` sub-workspace, pair-switch + idempotent response
  (note 6a); dual-scope membership in one tenant → no `.maybeSingle()` blow-up and no
  23505 (note 6b/6c, CI-39 schema regression test); `switch_active_tenant(uuid)`
  wrapper routes through `switch_active_membership(p_tenant_id, NULL)` and existing
  call sites pass unchanged.
- **Console:** resolver fixtures — sub-tenant token → overview screen (no content
  routes); legacy token (sub-tenant claim + stale `specy-console`) → still gated
  (claim-keyed); root token → app; claim-less → claim-less onboarding. Overview:
  sub-workspace selection calls `switch_active_membership` and re-mints scoped
  (pair-asserted: both columns correct, wrong-tenant pair rejected by the guard);
  switching to a root workspace clears `active_sub_tenant_id`; membership removal
  nulls both pointers when applicable; create-own → independent workspace + switch
  + `refreshSession()`; flag off → hidden with hint; cap enforced; personal-workspace
  switch always available (CI-36). Cards list cross-tenant + `explicit` sub-workspaces
  (CI-40); switcher footer "Externe Zugänge" present iff `hasSubTenantMemberships`.
- **Onboarding plumbing (CI-41):** sub-tenant-scoped session loads
  `workspace-state`, switches, and creates a workspace without any `specy-console`
  requirement; console content routes still reject it.
- **Plugin gating coherence (CI-44):** fixture account with only
  `user_roles: ["user"]` → PluraDash sidebar entry **not** rendered (or only surfaces
  whose Worker gates accept `user`); `support` account → full sidebar; every rendered
  plugin route's Worker gate accepts the fixture role (no visible-but-broken pages).
- **Visibility override (CI-45):** `NULL` → baseline behavior unchanged; override
  `['support']` → `user` account loses the sidebar entry, `support` keeps it; override
  `[]` → both see it; `user`/`admin` PATCH → 403; super-admin PATCH → applied and
  immediately reflected in sidebar/routes; `access.claims` matching still enforced
  alongside the override; baseline (`access.anyRole`) untouched in plugin source.
- **Pinned PAT over sub-tenant (CI-42):** mint intent without sub-tenant scope →
  token carries the resolved sub-tenant pair and **no** `specy-console`.
- **Link constraint (CI-43):** `team` + fixed sub-tenant → DB check violation / API
  400; Persona-1 scope-keyed regression per CI-39.
- **Run the `tests` skill gates** (`npm test`, `npm run build`).

## 6. Decisions

| # | Decision | Resolution |
|---|---|---|
| D31 | Enforcement point for "no console" | **Audience removal in hook v2** (single authoritative mint point) + console guard keyed on the `sub_tenant_id` claim for legacy tokens. No new middleware, no per-route flags |
| D32 | Delete vs. repurpose the existing sub-tenant console affordances | **Repurpose, not delete**: entry grants, lifecycle RPCs, provisioning flows all stay (CI-30); only the content surface and the `specy-console` audience change. The invite flow's "Benutzer" level keeps provisioning the same rows |
| D33 | Self-service workspace creation for sub-tenant identities | **Keep, flag-gated as shipped** (D26): creation yields an **independent** root workspace (admin, no sub-tenant association — CI-37) and switches the active membership, legitimately restoring console access for that own workspace (CI-31). Operators wanting locked-down SSO identities disable the per-user flag |
| D34 | Onboarding screen vs. block screen for sub-tenant sessions (rev. 2) | **One screen, two variants**: `/onboarding` serves both the claim-less recovery case (Chunk 1.6) and the sub-tenant workspace-overview case (§2.4). A dedicated "Externer Zugang" block screen is dropped — the overview *is* the sub-tenant's legitimate (content-less) surface |
| D35 | Should sub-tenants get `specy-mcp`? | **No change**: `specy-mcp` is agent-identity only. External apps needing MCP on behalf of a sub-tenant use a PAT-pinned agent-account flow (out of scope) |
| D36 | Naming | **"Externer Zugang"** = user-facing term for sub-tenant-scoped identities (overview-screen copy); "Sub-Arbeitsbereich" remains the admin-facing structure term |
| D37 | Registration-link level semantics (rev. 2) | Links gain a `member_level` selector mirroring the invite flow: **Benutzer** → `user_bound` sub-workspace (SSO identity), **Team-Mitglied** → root staff membership. Level answers *where the membership lives*; the link's `tenant_roles` answer *what the identity may do*. Admin deliberately absent from links (shareable-link escalation risk; invite flow covers it — open item §7) |
| D38 | `user_roles` vs `tenant_roles` (rev. 2) | **Strict separation** (§2.3): `user_roles` = platform feature access; `tenant_roles` = workspace management + SSO entitlement payload for external apps. Neither can grant the other's domain (CI-33/34/35). No schema change needed — the shipped mint/validation paths already source them from disjoint tables; the separation is codified as invariants + documentation |
| D39 | Sub-workspace switching mechanism (rev. 3) | A per-user **sub-tenant preference** (`user_profile.active_sub_tenant_id`) exists, but is only ever written **together with** `active_tenant_id` by the new `switch_active_membership(p_tenant_id, p_sub_tenant_id)` RPC — the pair is validated by the guard trigger as one unit and root switches reset the sub-tenant pointer. Writing the sub-tenant pointer alone can never resolve (wrong-tenant hazard); no `tenant_users` change; root users unaffected |
| D40 | Where sub-workspaces appear in the switcher (rev. 2) | **Never as switchable entries.** Switcher = root memberships only; sub-workspace membership is surfaced exclusively through the overview screen's cards, plus a passive **"Externe Zugänge"** footer link to `/onboarding` (review point 5) so root-session users retain a navigation path to their sub-workspaces |
| D41 | Cross-tenant card data source (rev. 3) | SECURITY DEFINER RPC `list_my_sub_tenant_memberships()` — the Chunk 1.6 `sub_tenants` RLS narrowing (own-scope/own-bound) cannot express cross-tenant explicit rows, and widening the table policy would reopen the enumeration leak the narrowing closed. Read-only, `current_user_id()`-resolved, no writes |
| D42 | Persona-1 duplicate semantics (rev. 3) | Acceptance short-circuits **per target scope**, not per tenant: a `team` link checks `sub_tenant_id IS NULL`, a `benutzer` link checks the provisioned/matching sub-workspace scope. An account holding both scopes in one tenant therefore gains the second membership on acceptance instead of being silently returned the first |
| D43 | Plugin role visibility control (rev. 3) | **Core-owned override on the provider side** (§2.7): `plugins.required_roles` (NULL = plugin-declared `access.anyRole` baseline, `{}` = all authenticated, non-empty = any-of `user_roles` match), writable only by super-admin via `PATCH /api/plugins/:id/visibility` (claim-based — the existing `admin_update_plugins` RLS admits `admin`, and column grants cannot distinguish super-admin sessions under `authenticated`). The override replaces, never intersects, and never relaxes Worker gates/RLS — it complements the plugin-repo CI-44 repair (D-item 15) instead of replacing it |

## 7. Open Items

- Live-DB verification of the hook re-issue against production claim drift (same
  checklist as the 2026-12-06 hotfix).
- Admin-level registration links (root + `is_tenant_admin`): deliberate default-off
  (D37); revisit only if a real operator need appears.
- External-app developer documentation: extend
  [`../agents/oauth-unified-authentication.md`](../agents/oauth-unified-authentication.md)
  with a "sub-tenant identity" section (claim contract incl. `tenant_roles` as the SSO
  payload, audience expectations, `user_roles` exclusion per CI-35, granted-content-only
  data access) once implemented.
- Optional later chunk: per-audience consent/branding for external apps — not required
  for this rework.

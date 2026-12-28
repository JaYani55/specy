# Sub-Workspace Lifecycle & Organization Onboarding Rework

> **Status:** Implemented (core + plugin, dev) 2026-12-14 — Phases A–C in the core repo
> (migrations `202612140001`/`202612140002`, core API + console; implementation record:
> [`../changes/2026-12-14-sub-workspace-lifecycle.md`](../changes/2026-12-14-sub-workspace-lifecycle.md)),
> Phase D in the PluraDash plugin repo (invite-flow redesign, role-aware acceptance incl.
> user-bound provisioning, member-removal content disposition, sub-workspace delete dialogs;
> plugin record: `plugins/pluradash/specs/changes/2026-12-14-sub-workspace-lifecycle-ui.md`).
> Remaining: live-DB migration verification + RLS matrix/RPC conformance suites at deploy time.
> §3.6 corrected by the isolation audit: pages/forms/schemas/products/events already use
> ownership-based `can_access_owned_row()` — the real gaps were five bare `is_tenant_member`
> metadata policies (closed).
> **Date:** 2026-12-14
> **Position:** **Chunk 1.6** — builds directly on [`rbac-rework.md`](rbac-rework.md) (shipped, Phases A–C)
> and [`tenant-roles-and-self-service-registration.md`](tenant-roles-and-self-service-registration.md)
> (implemented dev 2026-12-08, Phases A/B0/C/B/D). Feeds the plugin-side UX described in
> [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md).
> **Related:** [`../auth/rbac-two-tier-tenancy.md`](../auth/rbac-two-tier-tenancy.md) ·
> [`../auth/entry-access-grants.md`](../auth/entry-access-grants.md) ·
> [`../platform/multi-tenancy.md`](../platform/multi-tenancy.md)

---

## 0. Requirements (owner brief, 2026-12-14)

1. **Deletion, not only archival** — sub-workspaces can be truly deleted; archival stays available.
2. **Non-technical organization invite flow** — an organization admin invites a user and picks the
   user's permission level in one step: **Admin** (tenant-admin), **Team-Mitglied** (tenant staff),
   **Benutzer** (sub-tenant). Sub-workspaces become *implicit* and *tied to a user*, named
   `<Benutzername>-<Arbeitsbereichsname>`.
3. **Removing a sub-tenant user deletes their sub-workspace** — but never the auth account, and
   deletion of the sub-workspace *content* is an explicit, optional toggle.
4. **Sub-tenant self-service workspace creation** — an onboarded sub-tenant can create their own
   independent workspace for own projects; this capability is toggleable in the super-admin
   user-management options.
5. **Onboarding screen for workspace-less users** — e.g. a kicked-out sub-tenant can still end up
   in / create their own workspace instead of a dead end.
6. **Strict content isolation** — a sub-tenant sees only their own content, nobody else's.

---

## 1. Current-State Baseline (verified against dev)

- **Sub-workspaces** (`public.sub_tenants`, `202612010001`): `id, tenant_id, slug, name, status
  ('active'|'archived'), created_by`. Created explicitly by tenant admins (`api/routes/subTenants.ts`)
  or implicitly by per-registration registration links (`api/routes/tenantRegistration.ts` —
  `name = username`, no tenant name component). **No delete path exists** — only
  `PATCH /api/sub-tenants/:id` with `status ∈ {active, archived}`.
- **FK cascade behavior already in place** (relevant to deletion):
  - `tenant_users.sub_tenant_id` → `on delete cascade` (`202612010001`) — deleting a sub-workspace
    row removes its memberships.
  - `objects.sub_tenant_id` → `on delete cascade` (`202612010004`) — deleting a sub-workspace row
    would **hard-delete** its scoped objects.
  - `object_role_policies.sub_tenant_id` → `on delete cascade` (`202612010004`).
  - `api_tokens.pinned_sub_tenant_id` → `on delete set null` (`202612010003`).
  - Entry grants reference sub-tenants by `grantee_sub_tenant_id` (`202612080003`).
- **Organization UI** lives in the PluraDash plugin (D18 split): `plugins/pluradash/src/pages/
  OrganizationPage.tsx` + `SubTenantManagementCard.tsx` + `RegistrationLinksCard.tsx`. The invite
  card is email + a single *"Als Organisationsadministrator einladen"* checkbox; member management
  (admin toggle / suspend / remove) runs through plugin API routes over
  `pluradash.organization_invitations` (`plugins/pluradash/api/index.ts`). Sub-workspace invites for
  *existing* accounts are not part of this flow — today they only exist via registration links.
- **Every account always has a personal workspace**: the profile trigger bootstraps
  `tenants.default_for_user_id` **plus an active tenant-admin membership** in it
  (`202605240002`). `current_tenant_id()` (`202612010001`) falls back to membership ordering, so a
  user kicked out of a customer workspace silently lands back in their personal workspace — there is
  **no workspace-less state**, but also **no UI** that explains this or offers "create my own
  workspace"; the console just degrades (e.g. "Kein Arbeitsbereich verfügbar" in the plugin page) and
  there is no user-facing workspace-creation path at all (no route inserts into `tenants` outside the
  bootstrap trigger).
- **Isolation today:** exact-pair RLS on `objects` (D6, shipped) — end-users see only rows whose
  `sub_tenant_id` matches their claim; staff/root (`NULL`) see the full workspace; entry grants
  (`grantee_kind='sub_tenant'`) are the only opt-in cross-scope channel. **Known leaks:** the
  `sub_tenants` RLS lets *any* tenant member list **all** sub-workspaces (names/slugs of other
  users), and `tenant_users` reads may expose the workspace roster to sub-tenant-scoped members.

---

## 2. Design Constraints (continues Chunk 1/1.5 K-numbers)

| # | Constraint | Consequence |
|---|---|---|
| K17 | **`sub_tenant_id IS NULL` stays the server-reserved staff/root wildcard** (rbac-rework §4, CI-19) | Deletion/reassignment flows must never produce a NULL-wildcard membership out of a sub-tenant removal; no route may create NULL-scoped memberships |
| K18 | **Auth accounts are never deleted by tenancy operations** | Removing a user from a workspace or deleting a sub-workspace touches only `tenant_users` / `sub_tenants` / content rows — never `auth.users` / `user_profile` |
| K19 | **Core/plugin boundary (EUPL §4)** — the organization UI is PluraDash plugin surface; core ships APIs, RPCs and RLS only | Invite-flow redesign UI + delete dialogs = plugin repo (own change records); this plan defines the core contracts they consume; new hook/API contracts get registered in `specs/agents/plugin-hooks.md` / plugin docs |
| K20 | **One implementation of sub-workspace semantics** — naming, slug derivation, deletion orchestration live in core (SQL RPC / core routes); the plugin calls them | No duplicated slug/naming/cascade logic in plugin code |
| K21 | Migration discipline per K3/K6/K14: forward-only, idempotent, registered in `MIGRATION_ORDER_CORE` above the repair-RPC tail, DB snapshot before cutover | — |
| K22 | All new dashboard UI in German, no technical/meta copy in the interface (K8/K16) | — |

---

## 3. Target Model

### 3.1 Sub-workspace kinds and naming

- New column `public.sub_tenants.kind text not null default 'explicit'`
  `check (kind in ('explicit','user_bound'))`, plus `bound_user_id uuid null references
  auth.users(id) on delete set null` with `check ((kind = 'user_bound' and bound_user_id is not
  null) or (kind = 'explicit' and bound_user_id is null))`:
  - `explicit` — today's tenant-admin-created sub-workspaces (multi-member capable,
    `bound_user_id NULL`).
  - `user_bound` — implicit, tied to exactly one user (the onboarding result of an invite-as-
    Benutzer / per-registration link). 1:1 with its member, enforced via `bound_user_id` — *not*
    via `created_by`, which records the **inviting admin**.
- **Naming convention** for `user_bound` sub-workspaces: display name
  `<Username>-<Arbeitsbereichsname>` (e.g. `Max-Muster-Plura GmbH`), slug derived with the existing
  transliteration rules (`subTenants.ts` `generateSubTenantSlug` semantics, promoted into the shared
  SQL provisioning RPC) plus uniqueness suffixing. The name is a **creation-time snapshot** — later
  renames of user or workspace do not propagate (D23).
- Registration-link per-registration mode switches to the same convention (D24).

### 3.2 Permission levels in the invite flow (UI semantics, plugin-side)

| Option (UI) | Membership produced |
|---|---|
| **Admin** | `tenant_users` row: root scope (`sub_tenant_id NULL`), `is_tenant_admin = true` |
| **Team-Mitglied** | `tenant_users` row: root scope, `is_tenant_admin = false`, default staff `tenant_roles` |
| **Benutzer** | `tenant_users` row scoped to a **newly provisioned `user_bound` sub-workspace** (`is_tenant_admin = false`) |

The role selector replaces the single admin checkbox. Registration links remain as the advanced
bulk surface (unchanged position in the page), now sharing the same provisioning RPC.

### 3.3 Deletion semantics

- **Delete sub-workspace** (`DELETE /api/sub-tenants/:id`, tenant admin, body/query
  `content: 'reassign' | 'delete'`, default `reassign`):
  - `reassign` — scoped `objects` rows are moved to workspace root (`sub_tenant_id = NULL`) inside
    the same transaction, then the sub-workspace row is deleted (cascades memberships and role
    policies). Content stays, becomes staff-visible workspace content.
  - `delete` — scoped content rows are hard-deleted (explicitly listed + deleted *before* the row
    delete so the operation is auditable; the FK cascade is the backstop, not the mechanism).
  - Registration links referencing the sub-workspace are invalidated: `UPDATE
    tenant_registration_links SET status = 'revoked', sub_tenant_id = NULL WHERE sub_tenant_id =
    p_id`. The status check constraint (`202612080002`) allows only `{'active','revoked'}` —
    expiry itself is `expires_at`-based, so `'expired'` is **not a writable status** and would
    abort the RPC with a constraint violation.
  - **PATs pinned to the sub-workspace are revoked, not re-scoped:** `api_tokens.pinned_sub_tenant_id`
    is `ON DELETE SET NULL` — a plain delete would silently *widen* pinned PATs from sub-workspace
    scope to root/staff scope. `delete_sub_tenant()` therefore first runs `UPDATE api_tokens SET
    revoked_at = now() WHERE pinned_sub_tenant_id = p_id AND revoked_at IS NULL` before the row
    delete.
  - Entry grants with `grantee_kind='sub_tenant'` referencing it are deleted.
  - **Non-atomicity guard:** the whole operation runs in one SQL RPC (D25) so a partial state
    (memberships gone, row alive) cannot occur.
- **Removing a sub-tenant user** (plugin member-removal route):
  - If the removed membership is sub-tenant-scoped and its sub-workspace is `user_bound` → the
    sub-workspace is **deleted** with the same RPC and the same `content` toggle (surfaced in the
    plugin's confirm dialog). The auth account and `user_profile` are untouched (K18).
  - `explicit` sub-workspaces are never auto-deleted by member removal — the member is detached
    only; admins delete explicit sub-workspaces explicitly.
- **Archival stays** as the soft path (`status='archived'`, blocks new bindings only).

### 3.4 Self-service workspace creation

- New per-user flag `public.user_profile.allow_independent_workspace boolean not null default true`
  — **the super-admin user-management option** (toggle per user in VerwaltungAccounts user rows,
  K22 German copy). A platform-wide default is deliberately *not* introduced (D26).
- New core route `POST /api/tenants/self` (authenticated user):
  1. Guard: flag true, else 403.
  2. Create `tenants` row (deterministic slug from the requested name + uniqueness, `created_by`
     = caller) — the **second user-facing path** ever to insert into `tenants`.
  3. Insert `tenant_users` membership (`is_tenant_admin = true`, `status='active'`).
  4. `switch_active_tenant()` to the new workspace (claims change at next mint — console forces
     `refreshSession()`, same contract as the existing switcher).
  - Built-in tenant-role definitions come for free via the new seeding trigger (Phase A item 6) —
    no role-seeding logic in the route.
  - Rate/cost cap: `system_config` key `core.workspace.self_service_max` (default `3`) counts
    workspaces where the user holds an admin membership *and* which they created
    (`tenants.created_by = user_id`) — bootstrap workspace excluded from the count (D26). Note:
    `tenants.created_by` **already exists** (`202605240001`, FK → `user_profile`, indexed, written
    by the bootstrap) — no DDL needed; the route simply populates it.
- Sub-tenants thus can hold two memberships (customer workspace as Benutzer + own workspace as
  Admin) and switch between them with the existing switcher.

### 3.5 Onboarding screen (workspace-less / kicked-out recovery)

- No user can end up with *zero* memberships (bootstrap guarantee — the personal workspace always
  exists, and `current_tenant_id()` already ignores a non-backed `active_tenant_id` via its
  exists-check, falling back to the personal workspace), but the console has no story for "your
  active workspace membership ended". Two states must be handled:
  1. **Orphaned active pointer** — `user_profile.active_tenant_id` still points at the workspace the
     user was removed from. Hygiene fix (Phase A): a trigger on `tenant_users` (DELETE or
     `status` leaving `active`) nulls `active_tenant_id` when no active membership for that tenant
     remains, instead of leaving the stale UUID.
  2. **No tenant claims at all** — only the pre-bootstrap edge (hook v2 mints no tenant claims,
     CI-6).
  New core SPA route **`/onboarding`** (German, K22), shown when `AuthContext` resolves **no active
  tenant membership**, when `TOKEN_REFRESHED` delivers a token whose `tenant_id` no longer matches
  an active membership of the user, or via the explicit switcher entry point:
  1. **"Dein persönlicher Arbeitsbereich"** — switch to the bootstrapped personal workspace
     (`switch_active_tenant` + `refreshSession()`).
  2. **"Eigenen Arbeitsbereich erstellen"** — create form → `POST /api/tenants/self`; hidden with
     a hint when the super-admin flag is off.
  3. **"Mit Einladungslink beitreten"** — paste invite/registration link.
- Entry points: automatic redirect from the workspace resolver when no active membership exists;
  manual link from the workspace switcher and from the plugin organization page's empty state.

### 3.6 Isolation hardening (requirement 6)

- **`sub_tenants` RLS narrowing:** select becomes *own row only* for sub-tenant-scoped members
  (`bound_user_id = current_user_id()` — direct, no claim join needed thanks to the new column;
  root/staff members and tenant admins keep full read. Tenant admin write unchanged. This closes
  the "sub-tenant can list all sub-workspaces incl. other users' names" leak.
- **`tenant_users` roster audit:** verify (and narrow where needed) that a sub-tenant-scoped member
  cannot enumerate other members' rows beyond what the member-list RPCs already gate to staff.
- **Content isolation beyond `objects`:** `sub_tenant_id` scoping exists only on `objects` and
  `tenant_users`; the member-read arms of `pages`, `forms`, `page_schemas` and the
  `products`/`events` aggregate tables grant via `is_tenant_member(tenant_id)`, which is **true**
  for sub-tenant-scoped members — a Benutzer could currently read the whole workspace's pages and
  forms over PostgREST. These member arms are narrowed to root members
  (`is_tenant_member(tenant_id) AND current_sub_tenant_id() IS NULL`); sub-tenant access flows
  exclusively through the existing `has_entry_grant(...)` arms (entry grants already cover
  objects/pages/page_schemas/forms/products/events — the intended sharing channel). Published/anon
  branches stay untouched (K15).
- **Objects exact-pair** stays as shipped (D6): end-users read via `get_object` /
  `list_objects_for_caller` only; entry grants remain the sole opt-in cross-scope channel. Regression
  tests added.
- Plugin org page remains admin-gated (no sub-tenant surface there).

---

## 4. Implementation Plan

### Phase A — DB foundation (migration `2026MMDD0001_sub_workspace_lifecycle.sql`)

1. `ALTER TABLE public.sub_tenants ADD COLUMN IF NOT EXISTS kind text not null default 'explicit'`
   + check constraint; `ADD COLUMN IF NOT EXISTS bound_user_id uuid null references
   auth.users(id) on delete set null` + kind/bound consistency check; backfill: existing rows keep
   `explicit`/`bound_user_id NULL`. Trigger on `tenant_users`: inserts/updates onto a `user_bound`
   sub-workspace require `user_id = bound_user_id` (CI-23 enforcement needs the explicit binding —
   `created_by` is the inviting admin, not the member). The same trigger family **rejects bindings
   to non-active sub-workspaces at the DB layer**: when `NEW.sub_tenant_id IS NOT NULL` is set or a
   membership is reactivated (`status → 'active'`), `sub_tenants.status` must be `'active'` —
   archival then blocks new bindings in the database, not only in the API.
2. `ALTER TABLE public.user_profile ADD COLUMN IF NOT EXISTS allow_independent_workspace boolean
   not null default true`. Trigger on `tenant_users` (DELETE or `status` leaving `active`):
   null `user_profile.active_tenant_id` when it still points at that tenant and no active
   membership remains (orphaned-pointer hygiene — `current_tenant_id()` already ignores a non-backed
   pointer, but the stale UUID must not survive).
3. `CREATE OR REPLACE FUNCTION public.provision_user_bound_sub_tenant(p_tenant_id uuid, p_user_id
   uuid, p_username text, p_actor_user_id uuid default null)` — `SECURITY DEFINER`, single shared
   provisioning path (K20): derives `<username>-<tenant name>` display name + unique slug, inserts
   the `user_bound` row (`bound_user_id = p_user_id`, `created_by = coalesce(p_actor_user_id,
   p_user_id)` — admin invitations record the inviting admin, self-registration records the user
   as today), returns the id.
   **`REVOKE EXECUTE FROM anon, authenticated; GRANT EXECUTE TO service_role`** — both callers run
   server-side *after* token/invitation validation (core registration-link acceptance,
   plugin invite acceptance via service client); granting it to `authenticated` would let any
   logged-in user provision user-bound sub-workspaces in arbitrary tenants over PostgREST, while
   an admin check inside the function would break the legitimate acceptance path (the accepting
   user is not yet a member, let alone an admin).
4. `CREATE OR REPLACE FUNCTION public.delete_sub_tenant(p_sub_tenant_id uuid, p_actor_user_id
   uuid, p_content_mode text default 'reassign')` — `SECURITY DEFINER`, the **only** deletion
   implementation (K20). The actor is an **explicit parameter**, not JWT-derived:
   `current_user_id()` is `coalesce(auth.uid(), request.jwt.claims->>'sub')` and evaluates to NULL
   under a service_role call (no `sub` in the claims) — an in-function `current_user_id()`/
   `is_tenant_admin()` check would fail for every legitimate deletion coming through the admin
   client. Authority is therefore verified explicitly against `tenant_users` for
   `p_actor_user_id`: an **active root membership** (`sub_tenant_id IS NULL`,
   `is_tenant_admin = true`, incl. support-grant liveness `revoked_at IS NULL AND expires_at >
   now()`) in the owning workspace. The route derives `p_actor_user_id` from the verified session —
   the service-role client is trusted to supply the authenticated actor (same trust model as every
   other admin-client write), never unverified client input.
   - rejects when the authority check fails (403 equivalent, audited),
   - `reassign`: `UPDATE objects SET sub_tenant_id = NULL WHERE sub_tenant_id = p_id` (and any
     future content tables registered here), delete entry grants for the sub-tenant,
   - `delete`: delete scoped objects, delete entry grants,
   - `UPDATE api_tokens SET revoked_at = now() WHERE pinned_sub_tenant_id = p_id AND
     revoked_at IS NULL` — revoke pinned PATs **before** the row delete; the `ON DELETE SET NULL`
     FK would otherwise silently widen them to root/staff scope,
   - invalidate `tenant_registration_links` rows: `SET status = 'revoked', sub_tenant_id = NULL`
   - `DELETE FROM sub_tenants WHERE id = p_id` (cascade removes memberships + role policies),
   - audit row into a new `sub_tenants_audit` table (action, actor = `p_actor_user_id`, mode,
     content counts).
   **`REVOKE EXECUTE FROM anon, authenticated; GRANT EXECUTE TO service_role`** — both RPCs are
   server-side only (see item 3); the core DELETE route invokes this via the admin client
   (documented, audit-logged K7-style exception — the function is the authority, not the client).
5. `2026MMDD0002_sub_tenant_isolation_hardening.sql` — RLS narrowing per §3.6: `sub_tenants`
   select own-row-only for sub-tenant-scoped members; `tenant_users` roster narrowing; member-read
   policies on `pages`, `forms`, `page_schemas`, `products`/`events` aggregate tables restricted to
   root members (`is_tenant_member(tenant_id) AND current_sub_tenant_id() IS NULL`) with sub-tenant
   access exclusively via the existing `has_entry_grant(...)` arms; published/anon branches
   untouched.
6. **Built-in tenant-role seeding for new workspaces** (same migration): the built-ins
   (`member`/`editor`/`tenant-admin`) are seeded only by a one-time `INSERT` for tenants existing
   at migration time (`202612080001`); the sole `AFTER INSERT ON public.tenants` trigger
   (`create_default_tenant_membership`) bootstraps the owner membership, **not** role definitions —
   so every workspace created afterwards (bootstrap of new signups included) currently has no
   definitions. Fix: `CREATE TRIGGER seed_builtin_tenant_role_definitions AFTER INSERT ON
   public.tenants` (idempotent insert of the three built-ins) + a one-time idempotent backfill for
   existing tenants missing them. `POST /api/tenants/self` then needs no role-seeding logic of its
   own — new workspaces are born with the built-ins.

### Phase B — Core API

6. `api/routes/subTenants.ts`:
   - `DELETE /api/sub-tenants/:id` (tenant admin; body `{ content: 'reassign' | 'delete' }`) →
     `delete_sub_tenant(p_id, p_actor_user_id := auth.userId, p_content_mode)` via admin client
     (service-role RPC; the actor comes from the **verified session**, never from the request body —
     see Phase A item 4).
   - `PATCH` keeps rename/archive; archive semantics unchanged, applies to both kinds (D27).
   - `POST` gains optional `kind: 'user_bound'` + `username` for admin-side manual provisioning
     (rare; the normal path is the invite flow).
7. `api/routes/tenantRegistration.ts`: per-registration acceptance switches to
   `provision_user_bound_sub_tenant()` via the admin client (naming convention D24).
8. New `api/routes/selfWorkspaces.ts` (or section in `accounts.ts`): `POST /api/tenants/self` per
   §3.4, plus `GET /api/auth/workspace-state` returning `{ hasActiveMembership, personalWorkspaceId,
   allowIndependentWorkspace, canCreate }` for the onboarding screen.

### Phase C — Console (core SPA)

9. `/onboarding` route + workspace resolver redirect (§3.5); German copy only (K22).
10. `VerwaltungAccounts.tsx`: per-user "Eigenen Arbeitsbereich erstellen erlauben" toggle writing
    `user_profile.allow_independent_workspace` (super-admin user-management options).

### Phase D — Plugin workstream (PluraDash repo — separate change records, K19)

11. **Invite card redesign** in `OrganizationPage.tsx`: role selector Admin / Team-Mitglied /
    Benutzer (replaces the admin checkbox); for existing-account invites the acceptance flow calls
    `provision_user_bound_sub_tenant` via the plugin API; confirmation copy states the resulting
    permission in plain language.
12. **Member removal rework** in `plugins/pluradash/api/index.ts`: remove-member for sub-tenant-
    scoped memberships of `user_bound` sub-workspaces calls `delete_sub_tenant()` (service client,
    `p_actor_user_id` from the plugin's verified session) with the user-chosen `content` mode;
    confirm dialog with optional "Inhalte löschen" checkbox (default off = reassign). Account
    deletion never offered here (K18).
13. **Sub-tenant card simplification** (`SubTenantManagementCard.tsx`): auto-created (`user_bound`)
    sub-workspaces shown read-only with member chip; rename + archive kept; **delete** action with
    the content toggle for both kinds; archival stays available.
14. Registration-links card: label update to the new naming convention.

### Phase E — Isolation hardening & tests

15. RLS policy matrix extension (see §6).

---

## 5. Compatibility Invariants (must-not-break; continues CI-19)

| # | Invariant | Handling |
|---|---|---|
| CI-20 | Deleting a sub-workspace **never** deletes an auth account or `user_profile` row | `delete_sub_tenant()` touches only tenant-scope tables (K18); test asserts `auth.users` untouched |
| CI-21 | Deletion never produces a NULL-wildcard membership or silently re-scopes a user to root — and never **widens** a pinned PAT | `reassign` moves **content**, never memberships; memberships are cascade-*deleted*; hook then mints no tenant claims for that user (CI-6 path); PATs pinned to the deleted sub-workspace are **revoked** before the row delete (the `ON DELETE SET NULL` FK must not turn a sub-workspace pin into a root pin) |
| CI-22 | Content disposition is explicit: default is non-destructive (`reassign`), hard delete requires the explicit toggle | API default + UI checkbox default off; audit row records mode + counts |
| CI-23 | `user_bound` sub-workspaces stay 1:1 — no second member can be attached | `sub_tenants.bound_user_id` (NOT NULL for `user_bound`, NULL for `explicit`, check-constrained); membership inserts on a `user_bound` row are trigger-restricted to `user_id = bound_user_id` — `created_by` is the inviting admin and cannot serve as the binding |
| CI-24 | Existing explicit sub-workspaces, registration links (fixed mode), entry grants, PAT pins keep working byte-identically after the migration | Additive migration; fixed-mode links keep `sub_tenant_id` binding; grants unchanged |
| CI-25 | A kicked-out sub-tenant always has a reachable fallback (personal workspace) and, when allowed, a creation path — never a dead-end console | Membership-removal trigger nulls an orphaned `active_tenant_id`; onboarding screen + `workspace-state` endpoint trigger on claims-less sessions *and* on active-membership loss (`TOKEN_REFRESHED` re-mint); regression tests for both fixtures |
| CI-26 | Sub-tenant-scoped members cannot enumerate other sub-workspaces, the workspace roster, or workspace-wide pages/forms/schemas/products outside explicit entry grants | RLS narrowing §3.6 incl. member-arm root-only restriction on `pages`/`forms`/`page_schemas`/`products`/`events`; policy-matrix test per table (sub-tenant member → own rows + granted entries only) |

---

## 6. Test & Quality Plan

- **Migrations:** idempotency (double-run), `MIGRATION_ORDER_CORE` registration
  (`tests/coreMigrations.test.mjs`), DB snapshot before applying.
- **`provision_user_bound_sub_tenant`:** naming convention fixtures (umlauts, long names, duplicate
  collisions → suffixing), tenant-name component present, kind = `user_bound`, `bound_user_id` set,
  audit written; **privilege test** — `authenticated`/`anon` EXECUTE denied (PostgREST attempt →
  permission denied), service-role invocation succeeds.
- **`delete_sub_tenant`:** `reassign` → objects survive at root, memberships gone, links `revoked`
  (+ `sub_tenant_id NULL`), grants gone; `delete` → scoped objects gone, root objects untouched;
  **pinned PATs revoked, never re-scoped** (assert `revoked_at` set, `pinned_sub_tenant_id` never
  NULL on a live token); **actor-param authority** — service-role call with a non-admin
  `p_actor_user_id` → denied (regression for the `current_user_id()`-is-NULL-under-service_role
  trap: the in-function check must key on the parameter, never on JWT helpers); audit row records
  `p_actor_user_id`; `user_bound` auto-delete path via member removal; `explicit` row survives
  member removal (CI-23/CI-24).
- **DB guards:** membership insert/reactivation against an `archived` sub-workspace → rejected at
  the DB layer (not only via API); `seed_builtin_tenant_role_definitions` trigger fires for new
  tenants and the backfill closes existing gaps (workspace created post-`202612080001` → built-ins
  present).
- **Triggers:** membership insert on `user_bound` row with wrong `user_id` → rejected;
  membership removal nulls orphaned `active_tenant_id` (and leaves it when another active
  membership in the same tenant exists).
- **`POST /api/tenants/self`:** flag on → workspace + membership + active switch; flag off → 403;
  cap enforcement; slug uniqueness; second membership visible in switcher.
- **Onboarding:** claim fixture with zero tenant claims → resolver redirects; orphaned
  `active_tenant_id` fixture (pointer nulled, fallback to personal workspace) → resolver redirects;
  personal-workspace switch mints claims again; refreshSession contract honored.
- **RLS matrix:** `sub_tenants` own-row-only for sub-tenant members (via `bound_user_id`); staff
  full read; roster (`tenant_users`) enumeration denial for sub-tenant members; **member-arm
  narrowing regression** — sub-tenant member gets 0 direct rows on `pages`/`forms`/
  `page_schemas`/products/events without grants, granted entries readable via `has_entry_grant`
  arms, root staff unchanged, published/anon branches byte-identical (K15/CI-24); objects
  exact-pair regression (D6 unchanged).
- **Plugin:** UI changes tested in the plugin repo per its own gates; contract tests assert the
  plugin calls the core RPCs (no duplicated cascade logic).
- Run `npm run build` (prebuild runs `ensure-registry.mjs`) and the `tests` skill gates before
  handoff; implementation documented in `specs/changes/YYYY-MM-DD-sub-workspace-lifecycle.md`,
  shipped contract promoted into `specs/platform/multi-tenancy.md` (§ sub-workspaces) +
  `specs/auth/rbac-two-tier-tenancy.md` where applicable.

---

## 7. Decisions

| # | Decision | Resolution |
|---|---|---|
| D22 | Deletion mechanism & privilege model | **SQL RPC `delete_sub_tenant()`** — single implementation, atomic, auditable; FK cascades are the backstop, never the mechanism. **`service_role`-only EXECUTE** (revoked from `anon`/`authenticated`); both new RPCs follow this model — server-side callers only, no PostgREST surface. Under service_role the JWT-derived helpers are NULL (`current_user_id()` = `coalesce(auth.uid(), jwt.sub)`), so authority keys on the explicit `p_actor_user_id` parameter (active root membership + support-grant liveness), derived server-side from the verified session |
| D23 | Sub-workspace naming propagation | **Creation-time snapshot** — `<Username>-<Arbeitsbereichsname>` is fixed at provisioning; later renames of user or workspace do not rename the sub-workspace (explicit rename stays available) |
| D24 | Naming scope | Convention applies to `user_bound` sub-workspaces only (invite-as-Benutzer + per-registration links); explicit sub-workspaces keep admin-chosen names |
| D25 | Content disposition default | **`reassign` (to workspace root) is the default**; hard `delete` is opt-in per operation; no "orphaned" state between the two |
| D26 | Self-service gating | **Per-user flag** (`user_profile.allow_independent_workspace`, default on, super-admin toggle) + numeric per-user cap in `system_config`; no global on/off switch (per-user control is strictly more capable and avoids a second config surface) |
| D27 | Archive vs delete on `user_bound` rows | Archive remains allowed for both kinds (soft path for "user is on holiday" cases); delete is the destructive path with the content toggle |
| D28 | User↔sub-workspace binding | Explicit `sub_tenants.bound_user_id` column (check-constrained per kind) instead of deriving the binding from `created_by` (which records the inviting admin) — enables the 1:1 membership trigger and the own-row RLS predicate |
| D29 | Link invalidation status | Deleted sub-workspace references are set to `status = 'revoked'` (+ `sub_tenant_id = NULL`) — `'expired'` is not a writable status under the `202612080002` check constraint; expiry remains `expires_at`-derived |
| D30 | Registration-link display (owner decision 2026-12-14) | Registration links are **public distribution artifacts and copyable anytime**: the raw token is persisted alongside the hash (`tenant_registration_links.token_raw`, service-key-only column, `202612140003`) and the organization panel rebuilds the full URL per link. Overrides the show-once/K12 semantics **for registration links only** — invitations, PATs and publish tokens keep hash-only storage. Legacy links (pre-`202612140003`) cannot be recovered from the hash and show the creation-time-only hint |

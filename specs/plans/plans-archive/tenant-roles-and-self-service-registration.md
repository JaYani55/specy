# Tenant Roles, Per-Entry Access Control & Self-Service Registration

> **Status:** Implemented (dev) 2026-12-08 — Phases A, B0, C, B and D complete, including the organization-panel UI (D18 split: core API + PluraDash plugin panels; plugin record: `plugins/pluradash/specs/changes/2026-12-08-organization-onboarding-panels.md`).
> Core records: [`../changes/2026-12-08-tenant-roles-and-registration-links.md`](../changes/2026-12-08-tenant-roles-and-registration-links.md) (A/B0/C/B)
> · [`../changes/2026-12-08-entry-access-grants-objects-slice.md`](../changes/2026-12-08-entry-access-grants-objects-slice.md) + [`../changes/2026-12-08-entry-access-grants-rls-products-slice.md`](../changes/2026-12-08-entry-access-grants-rls-products-slice.md) (D, slices 1–4).
> Shipped contract: [`../auth/entry-access-grants.md`](../auth/entry-access-grants.md).
> Remaining: live-DB migration verification (`npm run migrations`) + end-to-end smoke test at deploy time.
> **Date:** 2026-12-07
> **Position:** Chunk 1.5 — builds directly on [`rbac-rework.md`](rbac-rework.md) (shipped, Phases A–C);
> feeds [`pluradash-durable-objects-d1-b2b2c-integration.md`](pluradash-durable-objects-d1-b2b2c-integration.md)
> Phase D (§"Registration links implement the onboarding layer that plan's invite flow targets" — this plan
> supersedes the *tenant-link* part of that plan's §3; its core-invitation promotion remains separate).
> **Related:** [`../auth/rbac-two-tier-tenancy.md`](../auth/rbac-two-tier-tenancy.md) ·
> [`../auth/authentication-authorization.md`](../auth/authentication-authorization.md) ·
> [`../auth/api-tokens.md`](../auth/api-tokens.md) · [`../platform/multi-tenancy.md`](../platform/multi-tenancy.md)

**Scope:**

1. **Platform self-service registration** — opt-in public sign-up form, off by default,
   super-admin-controlled, with a deployment-derived (TLD-aware) registration link.
2. **Tenant registration links** — tenant-admin-activated single-use/limited-use links that
   onboard new users **as sub-tenants** of the tenant, with scoped roles.
3. **Atomic per-entry access control** — tenant-admin-managed grants on individual entries
   (objects, products, pages, forms, events, schemas): *which tenant / role / principal may
   access this specific entry*.
4. **Tenant-role system** — per-tenant named roles defined and assigned by tenant admins,
   usable for RBAC gating and as referencable access-control subjects inside apps.
5. **Sub-tenant management** — tenant-admin CRUD for sub-tenants (Phase B0): the
   organization panel gets a management surface for the sub-tenants that tenant
   registration links create and attach to; core ships the API, the plugin ships the UI
   (D18 split, same as the link generator).

**Explicit non-goals:** changing platform roles (`user_roles`), paid-tier entitlements
(`support`, PluraDash wallets/seats), or the Durable Objects realtime tier (Chunk 2 Phase E).

---

## 1. Design Constraints (continues rbac-rework §1; K-numbers continue)

| # | Constraint | Consequence |
|---|---|---|
| K9 | **Tenant roles must never appear in or alter `user_roles`/`is_agent`/`token_audiences`** — platform authority stays JWT-platform-role-based | Tenant-role checks live in separate claims (`tenant_roles`, already shipped) and DB helpers; no hook change that mixes namespaces |
| K10 | **Paid tier is untouchable by tenant roles.** `support`/`super-admin` route gates and PluraDash paid-seat entitlements (wallets, AI credits, realtime tier via `objects.realtime.entitlement`) keep their existing role/seat checks | Tenant-role helpers may *narrow*, never *broaden*; no tenant-role path may satisfy a `requireAppRole`/`requireAnyJwtRole(['support',…])` gate |
| K11 | **Registration must be gated server-side**, not only in the UI (flag read from `system_config` in the route handler, not the SPA) | A disabled flag = 404/410 at the API; the SPA merely hides the entry point |
| K12 | New auth-user creation paths (platform register, tenant links) reuse the **hardened invitation lifecycle**: SHA-256-only token storage, raw shown once, expiry, rate limiting, single-use semantics | No parallel, weaker registration implementation |
| K13 | New users always get the base `user` platform role + `user_profile` (existing trigger bootstraps the personal default workspace) — unchanged | Tenant-link acceptance *additionally* sets the active-tenant pointer + membership (fixes the invite-flow gap: default-tenant resolution otherwise lands them in their personal workspace) |
| K14 | Migration discipline per K3/K6: forward-only, idempotent, registered in `MIGRATION_ORDER_CORE`, DB snapshot before each cutover | — |
| K15 | Entry grants are **additive** to the existing visibility model: published/anon surfaces, `api_token_required`, and membership branches stay as shipped in `202612010007`/`202612010008` | Grants can only *extend* read/write reach within the tenant boundary or to explicitly granted tenants — never to anonymous unless the entry is already public |
| K16 | All new dashboard UI in German, no technical/meta copy in the interface (K8) | — |

---

## 2. Platform Self-Service Registration (Phase A)

### 2.1 Flag & link

- **Flag:** `system_config` row `namespace='core', key='registration.enabled'` (`'true'`/`'false'`,
  default **off**). Super-admin toggle in `/admin/accounts` (VerwaltungAccounts) — new
  "Registrierung" card: on/off switch + the registration link display + optional origin override.
- **Registration link (dynamic, TLD-based):** resolved as `{origin}/register` where `{origin}`
  is resolved **strictly from `system_config`**: `core.registration.origin_override` → the
  Worker's configured public URL. **Never from incoming request headers** (`Origin`/`Referer`
  are client-controlled and would let a crafted request spoof the generated registration URL).
  The SPA never stores the link; the admin-settings API returns it resolved server-side.
- Optional companion flag `registration.require_email_confirmation` (default true): off =
  admin-created confirmed account; on = Supabase confirmation e-mail before first login
  (reuses the mail queue, `event_type: 'registration_confirmation'`).

### 2.2 Route & flow

- `GET /register` — public SPA route (core, `publicRoutes` slot). Flag off → renders the
  login page with a notice (no existence leak beyond what the login page already shows).
- `POST /api/auth/register` (public, rate-limited per IP like the mail queue):
  1. flag check (server-side, K11) → 404 when off;
  2. validate e-mail + username (existing username rules) + password (≥ 8, reuse invitation rules);
  3. reject if e-mail exists (same message semantics as the invite accept path);
  4. admin-client `createUser` (+ optional confirmation e-mail), `user_profile` insert
     (trigger bootstraps the personal default workspace, K13), base `user` role;
  5. audit-log the registration (action-logs pattern from `2026-09-11-db-snapshots-action-logs`).
- The registrant ends with **their own personal workspace only** — no tenant membership
  (tenant joins happen exclusively through invitations/tenant links, Phases B/C).

---

## 3. Tenant Registration Links (Phase B — lands AFTER Phase C, see §9)

### 3.1 Data model

`2026MMDD0002_tenant_registration_links.sql`:

```sql
public.tenant_registration_links (
  id, tenant_id, sub_tenant_id uuid null,     -- null = "new sub-tenant per registration"
  label, token_hash unique, status ∈ {active, revoked},
  tenant_roles text[] not null default '{}',  -- granted to every registrant; validated
                                              -- against tenant_role_definitions (Phase C,
                                              -- which ships BEFORE this phase)
  max_registrations int null,                 -- null = unlimited until revoked/expired
  registration_count int not null default 0,
  expires_at timestamptz null, created_by, created_at, updated_at,
  unique (tenant_id, lower(label))
)
```

- RLS: tenant admins manage own-tenant links; members read metadata (never the token);
  **public reads nothing** — lookup is token-hash based via the public route.
- Audit trigger → `tenant_registration_links_audit` (pattern: `tenant_support_grants_audit`).

### 3.2 Link semantics (decision D15)

| Mode | Behavior |
|---|---|
| **Per-registration sub-tenant (default)** | Each acceptance creates a **new `sub_tenants` row** (slug derived from the username, collision-suffixed) scoped to the tenant; the registrant becomes its sole member with the link's `tenant_roles`. B2C pattern: every end-user is an isolated sub-tenant — matches the v3 exact-pair isolation. |
| **Fixed sub-tenant** | Link carries a concrete `sub_tenant_id` (tenant-admin picks an existing sub-tenant when generating). Registrants join that sub-tenant as additional members. Team-onboarding pattern. |

**Single-coarse-role pattern for external B2B2C apps:** an app that manages its own atomic
RBAC in its D1 (Chunk 2 Phase F) should generate links assigning **one coarse role** —
the builtin `member` or a tenant-defined `end_user` role. The JWT stays small
(`tenant_roles` = 1 item) and its job is reduced to proving `(tenant_id, sub_tenant_id)`
membership; **granular permissions are enforced live by the customer's D1**, not by the
Specy token. Fine-grained `object_role_policies` / entry grants remain the Specy-side
mechanism for content actually stored in Specy.

### 3.3 Acceptance flow

- Tenant admin generates the link under **organization admin settings** (the
  `/admin/organization` page — UI slot stays plugin-owned per D18; core ships the API and
  data model). Raw link shown once: `{origin}/register/{token}` — resolved from
  `system_config` only (same strict rule as Phase A; no request-header origins).
- `GET /api/tenant-registration/lookup?token=…` (public): hash lookup → safe display data
  (tenant/organization name, sub-tenant mode, expiry, remaining uses); lazily expires.
- `POST /api/tenant-registration/accept` (public, **two personas** — B2B2C requires both;
  mirrors the workspace-invitation pattern):
  - **Persona 1 — existing authenticated user (bearer):** the caller sends their session
    bearer; the membership + sub-tenant resolution below run for the **authenticated
    `user_id`** (e-mail pre-confirmed, account kept as-is). This is the path for end-users
    who already hold a free Specy account from another customer's app — one identity, many
    workspace bindings. No duplicate-e-mail failure. **Already an active member of the
    tenant:** the accept succeeds **idempotently** — it sets
    `user_profile.active_tenant_id = tenant_id` and **returns the existing membership**;
    it does **not** decrement `max_registrations`, does **not** touch the membership row
    (no upsert — a unique-membership conflict cannot occur), and role unioning happens
    only when the link is in fixed-sub-tenant mode matching the member's `sub_tenant_id`.
  - **Persona 2 — new account (no bearer):** e-mail + username + password →
    duplicate-e-mail check rejects with the **structured error
    `{ error: { code: 'account_exists' } }`** (machine-readable, so an external app can
    switch cleanly to persona 1: log the user in, then re-accept with the bearer);
    otherwise create auth user + profile (K13) + base `user` role.
  - **Shared steps:**
    1. validate token (active, unexpired, uses remaining; atomic `registration_count + 1`
       guard against concurrent over-acceptance — persona 1 consumes a use too, **except
       the idempotent already-member path**);
    2. resolve/create the sub-tenant per mode (D15) — per-registration mode creates a new
       sub-tenant for existing users as well;
    3. insert membership `(tenant_id, sub_tenant_id, tenant_roles = link.tenant_roles,
       status='active')` — admin client (same documented exception as the invite accept; a
       brand-new member cannot pass membership RLS); **insert-only semantics: an existing
       `suspended`/`removed` row is rejected**, not silently revived;
    4. **set `user_profile.active_tenant_id = tenant_id`** (K13/P5) — first login (or the
       next token mint for persona 1) lands in the joined workspace, not the bootstrapped
       personal one;
    5. mark link consumption; audit.
  - **E-mail confirmation:** tenant-link acceptance creates **pre-confirmed** auth users
    (`email_confirm: true`) in both the browser Persona 2 path and the Headless S2S path
    (D20) — **independent of Phase A's** `core.registration.require_email_confirmation`
    toggle. Rationale: D20 immediately mints and returns a live session, so a pending
    confirmation state would produce a session the user cannot use; the tenant-admin
    activation of the link itself is the trust anchor. Platform `/register` keeps its own
    toggle semantics (Phase A untouched).
- **Headless server-to-server acceptance (B2B2C, §6 decision D20):** an external app's
  Worker (e.g. `app.client.com`) may accept a registration link **on behalf of** a user
  signing up on the client's own domain — no Specy-hosted page involved:
  - **Auth:** the request carries a **tenant-pinned `spc_` PAT**
    (`pinned_tenant_id` = the link's tenant, `allowed_aud` ⊇ `specy-customer-app`). The
    endpoint verifies the PAT (hash lookup, pin match, audience pin) and uses it as
    **tenant-scoped machine authority** for this link only — it must NOT act as the PAT's
    linked account and never mints that account's authority into the new user.
  - **Body:** the link token + the registrant's `email`, `username`, `password` (collected
    by the client's own UI on their domain).
  - **Response:** on success the endpoint **mints a real Supabase session for the new user**
    (admin `generateLink` → server-side `/verify` — the proven PAT-exchange mechanism) and
    returns `{ access_token, refresh_token, expires_at, user }` directly, so the client app
    can establish the session without a redirect to Specy.
  - **`account_exists`:** the structured error code from persona 2 applies verbatim — the
    client app switches to its own login flow and re-calls `/accept` with the resulting
    **user session bearer** (persona 1 semantics, including the idempotent already-member
    path). PAT-based calls can never hit persona 1 (a PAT is not the end-user's session).
  - All the shared acceptance steps (token validation, over-acceptance guard, sub-tenant
    resolution, membership insert, active-tenant pointer, audit) apply unchanged.
- **Kill-switch:** `system_config core.tenant_registration.enabled` (default on) lets a
  super-admin disable all tenant links platform-wide without touching tenant data (D14).
  Per-tenant activation is inherently the tenant-admin act of generating/revoking a link —
  no tenant-level "on/off" state beyond link existence.

---

## 3A. Sub-Tenant Management (Phase B0 — lands with Phase B; independent of Phases A/C)

Chunk 1 shipped the `sub_tenants` substrate (RLS: tenant members read, **tenant admin
write** — `202612010001`) but nothing exercises the write path: sub-tenants can today
only be created in the DB. This phase adds the management surface the organization
panel needs — both to give tenant admins direct control and to supply the sub-tenant
picker for Phase B's fixed-sub-tenant link mode (per-registration mode creates
sub-tenants server-side and does not require it).

**Split per D18:** core ships API + data model (no UI); the PluraDash plugin ships the
organization-panel UI (`OrganizationPage.tsx`, plugin repo). The plugin calls the core
routes with the admin's session bearer — data is core-owned, so no plugin schema.

### 3A.1 Core API — `api/routes/subTenants.ts`

- `GET /api/tenants/:tenantId/sub-tenants` — list for the active workspace: `id`, `slug`,
  `name`, `status`, member count (`tenant_users` rows with that `sub_tenant_id`),
  `created_at`. Guard: `requireTenantMember(c, tenantId)` (first call site for the
  shipped-but-unwired v3 guard).
- `POST /api/tenants/:tenantId/sub-tenants` — create (`name`; `slug` derived +
  collision-suffixed, per-tenant unique via the existing
  `sub_tenants_tenant_slug_key`). Guard: tenant-admin (`isTenantAdmin`).
- `PATCH /api/sub-tenants/:id` — rename, or `status` → `archived` (existing values
  `active`/`archived`; **deactivate, never delete**: `tenant_users`, `objects` and link
  references make hard deletes unsafe — an archived sub-tenant keeps its rows, stops
  link attachment and new memberships).
- `GET /api/sub-tenants/:id/members` — members of one sub-tenant (from `tenant_users`,
  RLS-visible only for own tenant).
- All writes go through the **user client** so `sub_tenants` RLS remains the enforcement
  layer; guards are a fast-path 403, not the authority.

**Member lifecycle stays out of B0:** memberships are created/removed by the link
acceptance flow (Phase B), the invitation flow (Chunk 2 Phase D), and the existing
user-scoped membership PATCH/DELETE routes. B0 is read-only on members (list + count) —
a later slice can add admin-initiated member moves if needed.

### 3A.2 Organization panel UI (plugin repo)

- New "Sub-Arbeitsbereiche" section in `OrganizationPage.tsx`: list with member counts
  and status badges, create dialog, rename, archive (with confirm — archived sub-tenants
  keep their members and objects), member drill-in (read-only). German per K16/K8.
- The Phase B link generator consumes this list for fixed-sub-tenant mode.
- Plugin-side changes documented in the plugin repo; no new hook target needed (plain
  core-API consumption).

### 3A.3 Boundary rules

- **NULL stays server-reserved (CI-19):** the management surface can never create a
  "root/staff" scope — every sub-tenant row is a concrete scope; `sub_tenant_id IS NULL`
  remains the wildcard only membership rows never get from this surface.
- Archiving a sub-tenant changes nothing retroactively: existing memberships and
  exact-pair object rows stay valid (end-user isolation is claim-pair based, not
  status-based); a suspended/archived scope only stops *new* bindings.
- No platform gates touched (K10); no `user_roles` interaction (K9).

## 4. Tenant-Role System (Phase C — ships BEFORE Phase B and Phase D)

Phase B's links validate `tenant_roles` against these definitions, and Phase D's grants
reference them — both consume this phase, so it cannot ship second.

### 4.1 Data model

`2026MMDD0001_tenant_role_definitions.sql`:

```sql
public.tenant_role_definitions (
  id, tenant_id, name text,           -- unique (tenant_id, lower(name))
  description text null,
  is_builtin boolean not null default false,   -- member / editor / tenant-admin seeded
  permissions jsonb not null default '[]',     -- machine-readable permission tags (§4.3)
  created_by, created_at, updated_at
)
```

- RLS: tenant admins manage; members read own-tenant definitions.
- **Validation trigger** on `tenant_users.tenant_roles` writes: every element must be an
  existing definition name for that tenant (or a builtin) — free-form roles end here;
  `object_role_policies.role_name` gets the same FK-by-name validation (v3 left it free text).
- Built-ins (seeded per tenant on first creation, immutable): `member` (read baseline),
  `editor` (content write), `tenant-admin` (reserved — maps to `tenant_users.is_tenant_admin`,
  **never assignable** as a mere role to avoid admin-via-role confusion; enforced by trigger).
  **Backfill:** the Phase C migration also seeds the built-ins for **all existing tenants**
  (`INSERT … SELECT FROM public.tenants ON CONFLICT DO NOTHING`) — pre-existing workspaces
  must satisfy the new `tenant_roles` validation trigger from the moment it applies, not
  only on their next mutation.

### 4.2 Claim & guard integration

- The `tenant_roles` JWT claim (shipped in v3) continues to carry **definition names** — no
  hook body change needed (K9); mint-intent pinning resolves them identically.
- New helpers: `public.current_tenant_role(p_role text)` (active-membership claim check) and
  `public.has_tenant_role(p_tenant_id, p_user_id, p_role)` (DB truth, cross-tenant safe —
  used by RLS; supports the support-grant liveness rules from `202612010006`).
- API: `requireTenantRole(c, tenantId, roles)` (shipped in v3) becomes the *only* sanctioned
  plugin-side tenant gate; MCP object tools accept tenant-role requirements.

### 4.3 Boundary rules (the core of item 5)

1. **No platform override:** tenant roles are consulted **only** on tenant-scoped surfaces
   (entries, plugin surfaces, MCP tenant tools). Every platform gate
   (`requireAppRole`, `requireAnyJwtRole(['support'…])`) and every paid-seat/entitlement
   check (wallets, AI credits, realtime tier) is evaluated **independently and first** —
   a `tenant-admin` role never satisfies them (K10).
2. **RLS never mixes namespaces:** tenant-role predicates may only *narrow within* an
   already-passing membership check (`is_tenant_member(tenant_id) AND has_tenant_role(...)`).
3. **Referencable from apps:** `permissions` tags are stable, tenant-defined strings
   (e.g. `objects.write`, `forms.results.read`) that frontend apps and plugins can query via
   a public-to-members RPC `list_my_tenant_permissions(tenant_id)` — the machine-consumable
   contract for app-internal gating (Chunk 2's D1 customer apps reference these).
   **B2B2C convention:** apps running their own D1-side RBAC deliberately keep the JWT
   coarse (see §3.2) and mirror their granular model in D1 — Specy tenant roles are the
   *bootstrap and fallback* layer, never a second granular engine to keep in sync.
4. **JWT is display-only for tenant roles:** authorization decisions that matter re-verify
   via `has_tenant_role()` (DB truth), consistent with the v3 lease semantics.

---

## 5. Atomic Per-Entry Access Control (Phase D)

### 5.1 Data model

`2026MMDD0003_entry_access_grants.sql`:

```sql
public.entry_access_grants (
  id,
  entry_type text not null,     -- 'object' | 'page' | 'form' | 'product' | 'event' | 'page_schema' | 'llm_spec' (extensible, check-constrained)
  entry_id uuid not null,       -- FK validated per type by trigger (no polymorphic FK)
  tenant_id,                    -- owning tenant (denormalized from the entry, trigger-kept)
  grantee_kind text not null,   -- 'tenant' | 'tenant_role' | 'user' | 'sub_tenant'
  grantee_tenant_id uuid null,  -- for cross-tenant grants
  grantee_tenant_role text null,-- references tenant_role_definitions of grantee tenant
  grantee_user_id uuid null,
  grantee_sub_tenant_id uuid null,
  permission text not null,     -- 'read' | 'write' | 'manage' (check-constrained)
  object_policy_id uuid null references public.object_role_policies(id),
                                -- OPTIONAL field-level projection binding for object
                                -- grants: explicitly ties the grant to a policy of the
                                -- OWNING tenant (never resolved by role name — role names
                                -- collide across tenants)
  granted_by, expires_at null, revoked_at null, created_at, updated_at,
  unique (entry_type, entry_id, grantee_kind, coalesce(grantee_tenant_id,…), coalesce(grantee_tenant_role), …, permission),
  -- policy binding only ever makes sense for object grants …
  constraint entry_grants_policy_object_check check (object_policy_id is null or entry_type = 'object')
)
```

- **Policy-binding integrity (BEFORE trigger):** when `object_policy_id` is set, the
  trigger verifies `object_role_policies.tenant_id = entry_access_grants.tenant_id` — a
  grant can never bind **another tenant's** policy UUID (the FK alone does not prevent
  cross-tenant binding). Trigger also validates `entry_id` against the type-appropriate
  table and stamps `tenant_id` from the entry (denormalization kept trigger-consistent).
- **Grantee-role integrity (same BEFORE trigger):** when `grantee_kind = 'tenant_role'`,
  the trigger verifies that `(coalesce(grantee_tenant_id, tenant_id), grantee_tenant_role)`
  exists in `public.tenant_role_definitions` — a misspelled or since-renamed role name
  cannot create a **silent dead grant** (a grant row that matches no future grantee).

- RLS: **tenant admin of the owning tenant** manages grants on own entries; grantees can
  read grants *about themselves* (why-do-I-have-access view); everyone else: nothing.
- Audit trigger; revocation/expiry enforced **inside the access helper**, not by cron
  (same pattern as support grants).

### 5.2 Evaluation order (additive, per K15)

Access to an entry = existing model **OR** grant:

```
existing: owner / same-tenant membership (+ tenant-role narrowing) / published-anon rules
grant:    entry_access_grants row (live, unrevoked, unexpired) matching
          (entry, grantee = caller's tenant | tenant_role | user | sub_tenant, permission)
```

- New helper `public.has_entry_grant(p_entry_type, p_entry_id, p_permission)` — SECURITY
  DEFINER-safe, reads caller identity from claims; the single predicate all affected
  enforcement points add as an `OR` arm.
- **Objects are the exception — RPC-level enforcement, never table-RLS arms (CI-17):**
  adding `OR has_entry_grant('object', …)` to a `SELECT` policy on `objects` would let
  grantees query `objects.data` **directly via PostgREST** and bypass `read_paths`
  projection (RLS filters rows, not JSONB keys — the v3 lesson). Therefore:
  direct `SELECT` on `objects` stays **staff-tier only**; `'read'` grants are checked
  **inside `get_object()` / `list_objects_for_caller()`** (with the same projection
  pipeline), and `'write'` grants inside `patch_object()`. RLS grant arms apply only to
  entities without a field-projection layer (pages, forms, products, events, schemas).
- **Cross-tenant reach is grant-scoped only:** a grant to `grantee_tenant_id = B` lets
  B's members (or a specific B-role/user/sub-tenant) read/write *that one entry* — it does
  not make them members of A, does not appear in their workspace switcher, and confers no
  other-A-row access (hard-tenancy cutover untouched).
- `permission = 'write'` implies `'read'`; `'manage'` is tenant-admin-only and never
  grantable cross-tenant (ownership stays with A; grants are leashes, not transfers).

### 5.3 Entity integration points

| Entity | Enforcement point | Route/MCP gating |
|---|---|---|
| `objects` | **RPC-level only (CI-17):** `get_object`/`list_objects_for_caller` + `patch_object` consult `has_entry_grant`; table SELECT stays staff-only; read-path projection applies via `object_policy_id` (explicit binding, D19) | `POST /api/objects/:id/patch` composed with the grant check |
| `pages` / `page_schemas` | RLS `OR has_entry_grant(…)` on select/update arms (draft+published; published-anon rules untouched) | schema/page deploy endpoints |
| `forms` | RLS read arm + results/answers read arm (submission arms **never** grant-gated — same rule as publish tokens) | results endpoints |
| `products` / events | RLS read arm on the aggregate tables; projected `objects` **inherit grants via the projection trigger** (copies `grantee`/`permission`/`object_policy_id` from the product onto the projected object, replacing stale rows; manual grant edits on projected rows are rejected — see below) | product MCP tools |
| `llm_specs` (tenant-owned) | RLS read arm; global/system specs excluded (CI-7 surfaces untouched) | — |

- **System-projected objects (CI-18):** manual grant create/update/delete on rows with
  `source_product_id` set (or the event-source equivalent) is refused — the projection
  trigger owns those grants, so manual edits would be silently overwritten by the next
  sync (same guard philosophy as `patch_object`'s projected-row refusal).

- **Dashboard:** a unified "Zugriff" (Access) panel per entry editor (objects first —
  extends `ObjectApiAccessControls.tsx`; then forms/pages/products) listing grants with
  add/revoke; German copy; grant targets resolved from tenant contacts + role definitions.
- **Object-role policies interplay:** `object_role_policies` stays the *field-level*
  (JSON-pointer) layer; entry grants are the *entry-level* layer. Field projection for a
  grantee is bound **explicitly** via `object_policy_id` on the grant (a policy of the
  **owning** tenant) — never by matching the grantee's role *name* against
  `object_role_policies.role_name`, which collides across tenants (two tenants both have
  an `editor`). A cross-tenant grantee with `read` and no `object_policy_id` receives full
  `data`; field-level restriction is opt-in via the bound policy.

---

## 6. Decisions

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D13 | Platform registration flag storage | (a) `system_config` key; (b) new settings table | (a) — pattern exists (`system_config`), single toggle |
| D14 | Tenant links vs platform master switch | (a) tenant links require platform flag on; (b) independent, with a super-admin kill-switch | (b) — the tenant-admin link act *is* the activation; platform flag governs only the open `/register` form; kill-switch for incidents |
| D15 | Tenant-link sub-tenant semantics | (a) new sub-tenant per registration; (b) fixed sub-tenant per link | both, link-level mode; default (a) B2C, (b) for team onboarding |
| D16 | Entry grants storage | (a) new `entry_access_grants`; (b) extend `object_role_policies` | (a) — policies are field-level and object-only; grants are entry-level and cross-entity |
| D17 | Tenant-role representation | (a) definitions table + names in `tenant_users.tenant_roles`; (b) UUIDs in claims | (a) — names keep the shipped claim contract stable; UUIDs would force a hook change (K9) |
| D18 | Tenant-link generator UI ownership | (a) core page; (b) PluraDash org-settings page slot, core API | (b) — `/admin/organization` is plugin-owned; core stays UI-neutral; consistent with D3(a) promotion path later |
| D19 | Field projection binding for object grants | (a) resolve `read_paths` by grantee role *name*; (b) explicit `object_policy_id` on the grant (owning-tenant policy) | (b) — role names collide across tenants; name-based lookup would project Tenant B's `editor` through Tenant A's policy |
| D20 | Headless S2S acceptance auth | (a) PAT acts as the linked account; (b) PAT = tenant-scoped machine authority for the link, new user gets their own minted session | (b) — the PAT never lends its account's authority to the registrant; session minting reuses the proven PAT-exchange mechanism |
| D21 | Sub-tenant lifecycle | (a) hard delete when empty; (b) archive status transition | (b) — memberships/objects/link references make deletes unsafe; archived sub-tenants keep rows, stop new bindings (same deactivate philosophy as other entities) |

## 7. Compatibility Invariants

| # | Invariant |
|---|---|
| CI-11 | Platform registration **off by default**; flag-off = 404 at the API for every registration surface (server-side, K11) |
| CI-12 | Tenant roles never satisfy platform-role or paid-tier gates (K9/K10); `user_roles` claim byte-identical to v3 |
| CI-13 | Hard tenancy cutover semantics unchanged: grants create **no** implicit memberships; workspace switcher lists unchanged; super-admin still needs self-grants |
| CI-14 | Publish tokens / `api_token_required` / anon-published surfaces behave byte-identically when no entry grants exist (additive-only, like CI-9 in Chunk 1) |
| CI-15 | Form public submission endpoints (`POST …/answers`) are never grant-gated |
| CI-16 | New-user bootstrap invariants hold: base `user` role, personal default workspace, profile trigger; tenant-link acceptance additionally sets the active-tenant pointer (fixes the invite-flow landing gap for the invitation path too — backport) |
| CI-17 | Direct PostgREST `SELECT` on `objects` stays staff-tier-only even for grantees — object grants are enforced inside `get_object`/`list_objects_for_caller`/`patch_object` only, so `read_paths` projection can never be bypassed via raw table reads |
| CI-18 | Grants on system-projected objects (`source_product_id` set) cannot be edited manually — the projection trigger owns them (copy-on-sync, replace-stale), mirroring the `patch_object` projected-row refusal |
| CI-19 | The sub-tenant management surface can never mint staff/root scope: memberships created via links/invitations always carry a concrete `sub_tenant_id`; `sub_tenant_id IS NULL` remains the server-reserved staff wildcard, unassignable from any UI or route |

## 8. Test & Quality Plan

- **Phase A:** flag-off 404 at API (not just UI); flag-on happy path; duplicate e-mail; rate limit; confirmation-flag matrix; audit rows; link origin resolution (override → configured Worker URL; request headers never consulted).
- **Phase B:** token lifecycle (generate → lookup → accept → expiry → revoke → max-uses), atomic over-acceptance race (concurrent accepts ≤ max_registrations), per-registration sub-tenant creation + slug collisions (new users **and** existing bearer personas), fixed sub-tenant mode, **persona 1: existing authenticated user attaches membership without duplicate-e-mail failure; already-member path idempotent (active-tenant switched, existing membership returned, `max_registrations` untouched)**, membership carries link `tenant_roles` (validated against Phase C definitions), **active-tenant pointer set**, insert-only semantics (suspended/removed membership rejected, not revived), kill-switch; **headless S2S (D20):** wrong-tenant PAT rejected, PAT without `specy-customer-app` audience rejected, minted session returned and RLS-valid for the new user, PAT-linked account gains no authority over the registrant, `account_exists` structured code triggers the persona-1 handoff.
- **Phase C:** definition CRUD (tenant-admin only), builtin immutability, `tenant-admin` name reserved, `tenant_users.tenant_roles` validation trigger rejects unknown roles, `has_tenant_role` cross-tenant safety + support-grant liveness, guard matrix: tenant role satisfies tenant surface, **fails** platform gate, fails paid-seat gate; `list_my_tenant_permissions` contract.
- **Phase D:** grant CRUD scoping (only owning-tenant admin), grant matrix per entity (grantee tenant/role/user/sub-tenant × read/write; cross-tenant read of exactly one entry; no membership side effects), revocation/expiry instant (helper-enforced), **PostgREST bypass closure: a grantee with `read` gets rows via RPC projection but zero rows from direct table SELECT** (CI-17), `object_policy_id` binding projects via the owning tenant's policy (D19; name-collision test with two tenants' identical role names), projection grant-copy for product objects + manual-grant-edit refusal on projected rows (CI-18), publish-token + anon behavior unchanged with zero grants (CI-14), form submissions ungated (CI-15), `patch_object` still enforces field-level policies on top of grants.
- **Phase B0:** sub-tenant CRUD scoping (non-admin member → 403 via RLS and guard), per-tenant slug uniqueness with collision suffixing, rename/archive transitions, archived semantics (no new link attachment, existing memberships and exact-pair object rows unaffected), member listing cross-tenant denial, member counts consistent with `tenant_users`, guard call-site matrix (`requireTenantMember`/admin check) — and CI-19: no route or UI path can produce a NULL-wildcard membership.
- **Migrations:** idempotency double-runs, `MIGRATION_ORDER_CORE` registration + dependency order (`tests/coreMigrations.test.mjs`), snapshot before each cutover-style migration.
- Run `npm run build` (prebuild runs `ensure-registry.mjs`) and the `tests` skill gates; plugin-side changes (org-settings UI slot) documented in the plugin repo.

## 9. Sequencing

1. **Phase A** (platform registration) — small, independent, ships first.
2. **Phase B0** (sub-tenant management) — independent of A/C; ships any time after
   Chunk 1. **Required before Phase B's fixed-sub-tenant link mode** (the admin must be
   able to create the sub-tenant to attach); per-registration mode does not need it.
3. **Phase C** (tenant roles) — **must land before B and D**: B's links validate
   `tenant_roles` against the definitions (no free-form roles from day one), and D's grants
   reference them.
4. **Phase B** (tenant links) — reuses A's registration primitives and B0's sub-tenant
   list; includes the invitation-flow backports (active-tenant pointer, suspension rule,
   existing-user persona).
5. **Phase D** (entry grants) — largest surface; entity-by-entity rollout
   (objects → forms → pages/schemas → products/events), each with its own change record.

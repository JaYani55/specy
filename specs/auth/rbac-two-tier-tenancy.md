# RBAC Two-Tier Tenancy — Scoped Roles, Audiences & Hard Cutover

> Status: Implemented (RBAC Rework v2 — see [`../plans/plans-archive/rbac-rework.md`](../plans/plans-archive/rbac-rework.md)
> and the change record `specs/changes/2026-11-28-rbac-rework.md`)

## Claim contract (hook v2)

`custom_access_token_hook` (migrations/202612010002) mints **top-level** JWT claims:

| Claim | Semantics |
|---|---|
| `user_roles` | platform roles (`user`/`admin`/`super-admin`) — unchanged |
| `is_agent` | unchanged |
| `tenant_id` | ACTIVE tenant — resolved from an **active** `tenant_users` row (v1 emitted the default tenant without membership validation; v2 does not) |
| `sub_tenant_id` | sub-tenant scope; **absent/NULL = staff/root wildcard** (full workspace) |
| `tenant_roles` | workspace-scoped roles of the active membership |
| `is_tenant_admin` | derived from the active membership row |
| `token_audiences` | entitled surfaces: `specy-console`, `specy-mcp`, `specy-objects-do`, `specy-customer-app`. **Sub-Tenancy Rework 2 (2026-12-16):** sub-tenant-scoped memberships (non-NULL `sub_tenant_id`) mint **without** `specy-console` — they are SSO-only identities (see [`../plans/plans-archive/sub-tenancy-rework-2-sso-identity.md`](../plans/plans-archive/sub-tenancy-rework-2-sso-identity.md)); the strip applies after both resolution paths incl. pinned PAT intents |

The standard `aud` claim stays `"authenticated"` — GoTrue validates it internally;
it is **never** overridden. Audience entitlement is checked per surface via
`token_audiences`.

**Claim separation (Chunk 1.7, CI-33/34/35):** `user_roles` = platform feature
access only; `tenant_roles` = workspace management + the SSO entitlement payload
external applications read from the token. Neither can grant the other's domain.

Users without an active membership emit **no tenant claims at all** (invariant CI-6).

## Two-tier isolation

| Principal | `tenant_id` | `sub_tenant_id` | Boundary |
|---|---|---|---|
| Staff/admin | `<tenant>` | NULL | full workspace |
| End-user | `<tenant>` | `<sub_tenant>` | exact `(tenant_id, sub_tenant_id)` rows |
| Super-admin | membership only | membership only | platform tables always; tenant data **only** via a self-granted, time-boxed `tenant_users` membership (`scripts/support-access.mjs`, **no API/UI/MCP path**) |

## Active-tenant switching

- `user_profile.active_tenant_id` (per-user, D4) — guarded by a `BEFORE UPDATE`
  trigger requiring an active backing membership; the only sanctioned write path
  is `switch_active_tenant()` (console switcher must force `refreshSession()`).
- `current_tenant_id()` prefers `active_tenant_id` backed by an active membership,
  else the membership-ordering fallback — insert DEFAULTs behave identically for
  users who never switch.

## PAT pinning (mint intents)

Pinned PATs carry `pinned_tenant_id` / `pinned_sub_tenant_id` / `allowed_aud`.
`exchangeApiTokenForSession()` writes a short-lived `api_token_mint_intents` row
immediately before the GoTrue magic-link exchange; hook v2 consumes it
(`DELETE … RETURNING`) and mints claims from the pinned scope — the intent is a
**scope hint, not authority** (membership liveness is re-verified). Pin mismatch
→ 401 `token-exchange/pin-mismatch`. Concurrent exchanges with different pins:
loser gets a 401 retry (automation-only path).

**Super-admin PATs** are allowed under hard tenancy (mandatory `expires_at` +
explicit `allowed_aud` pin); a super-admin token no longer confers tenant content
access.

## Support grants (self-grant ledger)

`tenant_support_grants` + `tenant_users.support_grant_id`. Revocation (trigger)
suspends the membership; **wall-clock expiry is enforced inside the access
helpers** (`is_tenant_member`, `is_tenant_admin`, `can_administer_user_in_tenant`,
`is_tenant_root_member`, `can_access_tenant_scope`) — zero cron dependency,
including tenant-admin mutations (escalation path closed). `has_active_support_grant()`
is a consistency guard, never an access path.

## Hard tenancy cutover

`can_access_owned_row` / `can_insert_owned_row` / `can_access_tenant_scope` grant
**no implicit platform-role reach**: tenant access flows exclusively through
ownership + membership. System-owned rows (`owner_user_id IS NULL`) remain a
platform surface managed via explicit super-admin policy arms (mirrors global
`llm_specs`). The `support` role keeps ALL privileges (documented global-role
exception, D10/CI-2). Webhook subscription policies gained the tenant-member path
(D12/CI-1) while the `is_support()` arm stayed verbatim.

## Field-level RBAC on objects

- `object_role_policies` (`read_paths`/`write_paths` per role, scope-unique).
- `patch_object(p_object_id, p_patch_ops, p_expected_version)`: RFC 6902 with
  pointer security (segment-boundary matching — `/item` never matches
  `/items/0`; move/copy dual validation; no dynamic SQL), optimistic locking
  (`current_version` in `errdetail`), read-path projection on the response,
  refusal for system-projected rows (`source_product_id`).
- End-users read via `get_object` / `list_objects_for_caller` (projected); direct
  `SELECT`/`UPDATE`/`DELETE` on `objects` is staff-tier only.
- `objects.version` bumps on every update (trigger) — also on projection syncs.

## Frontend publish tokens (opt-in)

`frontend_publish_tokens` + `api_token_required` on `pages`/`objects`/`forms`.
Default **false** everywhere — inert until a tenant admin opts in (CI-9). Gate is
read-only (submissions never gated), centralized in `api/lib/objectVisibility.ts`,
`fpt_`-prefixed, SHA-256 stored, raw shown once, admin-client queries strictly
filtered by token scope (K7 exception). Anon published RLS branches carry
`AND NOT api_token_required`; own members keep access via the unfiltered
membership branch.

### Console scope of published content (owner decision 2026-12-07)

Published tenant content is a **public delivery surface, not a console surface**.
The hard-tenancy cutover initially carried a blanket cross-tenant "published" arm
into the authenticated select policies of `pages`/`forms`/`llm_specs`, letting any
logged-in user read other workspaces' published content through PostgREST —
reverted by [`../../migrations/202612070001_console_published_scope_fix.sql`](../../migrations/202612070001_console_published_scope_fix.sql):

- **Authenticated users** see only their own rows, rows of workspaces they are a
  member of (`can_access_owned_row`), and published **system-owned** rows
  (`owner_user_id IS NULL`; for `llm_specs`: `tenant_id IS NULL` + published +
  `is_public` — CI-7, agent/MCP spec discovery depends on it).
- **Anon-key consumers** (deployed frontends, share pages, public REST delivery)
  keep the published branches byte-identical — those APIs read via the admin
  client with explicit status filters (`GET /api/schemas/:slug/pages`, share
  endpoints, revalidation) or via the anon role, so the narrowing cannot change
  their behavior.

## Entity visibility explainer ("Wer kann das sehen?")

Every entity editor renders a collapsible panel answering who can currently view
the entry — derived from DB truth, not from the asking user's own permissions:

- **API:** `GET /api/visibility/:type/:id` (`api/routes/visibility.ts`) —
  authenticated; callers may only inspect entities they can already see (owner,
  workspace member via the caller-scoped `is_tenant_member` RPC, support /
  super-admin, or system-owned rows). Returns only metadata (name, audience
  list, flags) — never content.
- **Computation:** `api/lib/entityVisibility.ts` (pure, unit-tested) — mirrors
  the RLS contract: membership/ownership console scope, system-owned platform
  surface, per-type public arms (published pages, share/API-enabled forms,
  `requires_auth`/`api_enabled` objects, global `is_public` specs, registered
  schema REST delivery, product/event delivery-page status).
- **Component:** `src/components/visibility/WhoCanViewPanel.tsx` — collapsible
  card; renders nothing when the entity is unsaved or the lookup is
  unavailable. Integrated into the object, form, MCP (spec), page-schema, page
  builder, product and event editors.

## Project capabilities (2026-12-27)

Core Projects reuse this same two-tier model rather than introducing project
memberships. `has_tenant_permission()` requires an active root membership,
exact permission-tag matching in `tenant_role_definitions.permissions`, and a
live support grant when present. Tenant admins derive authority from
`tenant_users.is_tenant_admin`; the reserved `tenant-admin` role name is not an
alternative authority path.

Assignable tags are `projects.read`, `projects.write`,
`projects.resources.read`, `projects.resources.manage`, and `projects.deploy`.
The 2026-12-30 Project Control Center adds `projects.content.manage` as the unified content-mutation tag; workspace mode also accepts legacy `projects.write` for it. Projects can opt into `access_mode = 'restricted'`, where `project_access_grants` assigns `projects.read`, `projects.content.manage`, `projects.resources.manage`, and `projects.deploy` per user or workspace role. The default `workspace` mode preserves the existing matrix, and root workspace admins retain full access in both modes.
Archive/restore/delete remains workspace-admin-only. Global platform roles do
not imply workspace access, and sub-tenant/SSO sessions receive no project
administration. Project scope does not alter the entity-visibility rules above.
Full matrix and API contract: [`../platform/core-projects.md`](../platform/core-projects.md) §3.

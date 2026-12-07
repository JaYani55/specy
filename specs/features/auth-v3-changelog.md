# Auth Changelog — v1 → v2 → v3 (Current State)

> **Type:** Change-history document (not a contract). The shipped contracts live in
> [`../auth/`](../auth/): [`authentication-authorization.md`](../auth/authentication-authorization.md),
> [`api-tokens.md`](../auth/api-tokens.md), [`oauth-mcp-authentication.md`](../auth/oauth-mcp-authentication.md),
> [`plugin-claims.md`](../auth/plugin-claims.md), [`rbac-two-tier-tenancy.md`](../auth/rbac-two-tier-tenancy.md).
> Implementation records: [`../changes/`](../changes/) (dates referenced below).

---

## How the Auth System Works Today (v3)

**Identity:** Supabase Auth is the sole identity provider — password sessions for
the console, OAuth 2.1 (Authorization Code + PKCE, Supabase as authorization
server) for MCP agents, and PATs (`spc_…`, SHA-256-hashed) for machine
integrations. PATs and OAuth both converge on **real Supabase sessions**, so RLS
behaves identically for humans, agents, and automation ("a PAT never carries
authority beyond its account").

**Claims:** a Postgres access-token hook (`public.custom_access_token_hook`)
mints **top-level** JWT claims on every sign-in/refresh:

| Claim | Meaning |
|---|---|
| `user_roles` | Platform roles (`user`, `staff`, `admin`, `super-admin`, `support`, `agent`) |
| `is_agent` | Exact-match `agent` role flag |
| `token_audiences` | Entitled surfaces (`specy-console`, `specy-mcp`, `specy-objects-do`, `specy-customer-app`); standard `aud` stays `"authenticated"` |
| `tenant_id` | **Active** workspace — resolved from an active `tenant_users` row (never emitted without membership) |
| `sub_tenant_id` | Sub-tenant scope; absent = staff/root wildcard |
| `tenant_roles` / `is_tenant_admin` | Roles/admin flag of the **active membership only** |
| `claims.<plugin_id>.*` | Plugin-declared claims, merged from the `plugin_claims` registry at mint time |

**Authorization layers (deliberately different freshness):**
- **RLS (Postgres)** — the authority. Helpers (`is_tenant_member`,
  `is_tenant_admin(tenant_id)`, `can_access_tenant_scope`, …) query
  `tenant_users` **live per statement**; suspension/demotion/expiry is instant.
- **API route guards (Hono)** — cheap claims-based checks (`requireAppRole`,
  `requireAudience`, `requireTenantMember/Role`), valid until token refresh
  (≤ 1 h lease semantics).

**Workspace model:** the JWT encodes exactly **one active workspace**. The full
membership portfolio lives in `tenant_users` (read live by the switcher and
RLS); switching = `switch_active_tenant()` RPC + forced `refreshSession()`.
PAT exchanges can **pin** `(tenant_id, sub_tenant_id, allowed_aud)` via
`api_token_mint_intents` without touching interactive state.

**Machine-write boundaries:** service-key use is confined to documented
exceptions (PAT validation, publish-token validation, invitation accept,
realtime flush); super-admin tenant access exists **only** via a self-granted,
time-boxed `tenant_support_grants` membership (operator script, no API/UI).
Plugins integrate via hooks (`authz.session.enrich`, `authz.access.decide`) —
they may decide only their own `plugin:`-namespaced surfaces.

---

## History

### v1 — Foundations (core launch)

- `migrations/Auth/Access_hook.sql`: first access-token hook — injects
  `user_roles` (from `user_roles`/`roles` tables) as a top-level claim.
- Flat role model: hierarchical `user < admin < super-admin`
  (`requireAppRole`) plus exact-match checks; RLS helpers
  `current_user_roles()` etc. read claims from `request.jwt.claims`.
- Console-only email/password login; no tenant awareness in the token.

### v2 — Unified Auth & Extensibility (OAuth, plugin claims, PATs)

- **2026-08-01 — OAuth 2.1 for MCP:** replaced the password-grant MCP `login`
  tool with Authorization Code + PKCE (Supabase as authorization server,
  dashboard consent UI, RFC 9728 resource metadata). Hook extended (last
  per-feature step of this era) with `is_agent` + `tenant_id` (default tenant,
  *without* membership validation).
- **Plugin claims (2026-09-09):** `Access_hook_plugin_claims.sql` merges
  plugin-declared custom claims from the `plugin_claims` registry (fail-closed
  resolvers, byte budgets). Design principle: *core owns the mechanism, plugins
  own the semantics* — the hook is never per-feature extended again.
- **Support role (2026-09-09):** paid-service entitlement claim with global
  `is_support()` RLS policies (logs, KB, tenant storage) — later preserved
  verbatim through the v3 cutover.
- **PATs (live 2026-11-17):** self-service revocable machine tokens
  (`spc_…`, hash-only storage), transparently exchanged for real sessions.
- **Hardening (2026-09-29, 2026-11-26):** claims-parsing repair for role
  arrays; API-wide PAT exchange fix — every Bearer route resolves tokens
  through `verifyAuthSession` (raw `spc_` strings are not JWTs).

### v3 — Two-Tier RBAC Rework (2026-11-28, current)

Implementation of [`../plans/rbac-rework.md`](../plans/rbac-rework.md), Phases A–C
(migrations `202612010001`–`202612010008`; live-DB test matrix §8 pending before
production rollout).

- **Hook v2 (`202612010002`):** tenant claims now come from the **active
  membership** (`tenant_id`, `sub_tenant_id`, `tenant_roles`,
  `is_tenant_admin`); membership-less users emit **no** tenant claims (CI-6);
  adds `token_audiences` (standard `aud` untouched), PAT mint-intent
  consumption, and support-grant expiry enforcement.
- **Two-tier tenancy (`202612010001`):** `sub_tenants` +
  `tenant_users(sub_tenant_id, tenant_roles)`; `NULL` = staff/root wildcard;
  active-tenant switching via `user_profile.active_tenant_id` +
  guarded `switch_active_tenant()`.
- **PAT pinning:** pin columns + `api_token_mint_intents`; super-admin PATs
  unlocked with mandatory expiry + `allowed_aud` pin.
- **Objects engine:** `object_role_policies`, `patch_object()` (RFC 6902,
  pointer security, optimistic locking, read projection), projected end-user
  reads via `get_object`/`list_objects_for_caller`.
- **Hard tenancy cutover (`202612010007`):** implicit super-admin/admin content
  reach stripped from RLS; tenant access only via membership; `support` role
  preserved verbatim (D10); super-admin works via `tenant_support_grants`
  self-grants (`202612010006`).
- **Frontend publish tokens (`202612010008`, opt-in):** `api_token_required`
  bearer gating for published pages/objects/forms; read-only, never a session.
- **Plugin authz hooks:** `authz.session.enrich` / `authz.access.decide`.
- **2026-12-06 — precedence hotfix (`202612060001`):** the v2 body used
  `event -> 'claims' - 'key'`, which Postgres parses as
  `event -> ('claims' - 'key')` (binary `-` binds tighter than `->`) →
  "operator is not unique" → availability-first degradation minted **partial**
  claim sets (`tenant_id` without `tenant_roles`/`is_tenant_admin`; CI-6 strip
  skipped). Hotfix re-issues the identical body with parenthesized extraction;
  guard test added (`tests/rbacRework.test.mjs`).

### Claim contract evolution

| Claim | v1 | v2 | v3 |
|---|---|---|---|
| `user_roles` | ✔ | ✔ | ✔ (unchanged semantics) |
| `is_agent` | — | ✔ (OAuth era) | ✔ |
| `tenant_id` | — | default tenant, unvalidated | **active** membership or absent |
| `sub_tenant_id` | — | — | ✔ (absent = root scope) |
| `tenant_roles` / `is_tenant_admin` | — | — | ✔ (active membership) |
| `token_audiences` | — | — | ✔ (surface entitlement) |
| `claims.<plugin>.*` | — | ✔ (registry merge) | ✔ (preserved through hook v2) |

**Standing invariants:** top-level claims only (never `app_metadata`); the hook
never hard-fails a login (availability-first degradation); shipped hook
migrations are immutable — changes ship as new `CREATE OR REPLACE` migrations;
PATs never exceed account authority; RLS re-verifies membership regardless of
claims.

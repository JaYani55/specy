# 2026-12-08 — Tenant Roles, Sub-Tenant Management & Registration Links (Chunk 1.5, Phases B0/C/B)

Implementation of [`specs/plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md).
**Phase A** (platform self-service registration) was already implemented (`Register.tsx`, `/register`/`/register-status`, registration config). This change implements **Phases B0, C and B** (core side). **Phase D** (atomic per-entry access grants) is NOT implemented yet — it ships entity-by-entity in follow-up changes per the plan's rollout rule.

## Summary

- **Phase C — tenant-role system:** `public.tenant_role_definitions` (unique per tenant, built-ins `member`/`editor`/`tenant-admin` seeded for ALL existing tenants); validation triggers end free-form roles — `tenant_users.tenant_roles` and `object_role_policies.role_name` writes must reference existing definitions; the reserved `tenant-admin` built-in is never assignable as a mere role; built-ins immutable. Integrity backfill seeds in-use role names as definitions so existing memberships/policies stay valid. Helpers `has_tenant_role` (DB truth, support-grant-liveness aware), `current_tenant_role` (claim + DB re-verification), `list_my_tenant_permissions` (app-referencable permission tags). CRUD API `api/routes/tenantRoles.ts`.
- **Phase B0 — sub-tenant management:** `api/routes/subTenants.ts` — list/create/rename/archive (archive-not-delete, D21) + read-only member lists. First wired call sites for `requireTenantMember`/`requireTenantRole`. CI-19 holds: no path mints the NULL staff/root wildcard. Organization-panel UI is plugin-repo work (D18 split — pending in the PluraDash repo).
- **Phase B — tenant registration links:** `public.tenant_registration_links` (per-registration vs fixed sub-tenant mode, D15; metadata-only member reads via column grants excluding `token_hash`; audit trail) + atomic consumption RPC `consume_tenant_registration_link` (service-role only; the over-acceptance guard). Routes `api/routes/tenantRegistration.ts`: tenant-admin link create/list/revoke (raw `trl_` token shown once), public lookup, public accept with **persona 1** (existing session; idempotent already-member path — no use consumed), **persona 2** (new pre-confirmed account + K13 bootstrap + active-tenant pointer via `switch_active_tenant`; structured `account_exists` error), and the **headless S2S acceptance** (D20: tenant-pinned PAT with `allowed_aud ⊇ specy-customer-app` mints the NEW user's own session; the PAT never lends its account's authority). Kill-switch `core.tenant_registration.enabled` (default on).
- **Supporting:** `mintSupabaseSession` exported from `api/lib/apiTokens.ts` (refresh-token capture for the S2S response); `getTenantRegistrationEnabled` in `api/lib/systemConfig.ts`.

## Files Added

- `migrations/202612080001_tenant_role_definitions.sql`
- `migrations/202612080002_tenant_registration_links.sql`
- `api/lib/tenantRegistration.ts` (pure logic: token generation/shape, link input validation, link state classification)
- `api/routes/subTenants.ts`, `api/routes/tenantRoles.ts`, `api/routes/tenantRegistration.ts`
- `tests/tenantRolesRegistration.test.mjs`

## Files Changed

- `scripts/lib/migration-order.mjs` (two entries above the repair-RPC tail, C before B)
- `api/index.ts` (route mounting: `/api` subTenants, tenantRoles, tenantRegistration)
- `api/lib/apiTokens.ts` (`MintedSession.refreshToken`, exported `mintSupabaseSession`)
- `api/lib/systemConfig.ts` (exported `CORE_NAMESPACE`/`getConfigValue`, `getTenantRegistrationEnabled`)
- `specs/plans/tenant-roles-and-self-service-registration.md` (status header), `specs/plans/README.md`

## Impact analysis

### Database

- Two additive, idempotent migrations; no existing table altered except via triggers (`tenant_users` write validation, `object_role_policies.role_name` validation — both enforced by `CREATE TRIGGER`, existing rows unaffected; in-use role names are backfilled as definitions first so no existing value can become invalid).
- New RLS: tenant admin manages both new tables; members read; `token_hash` excluded from `authenticated` column grants; audit tables admin-readable.
- `consume_tenant_registration_link` revoked from public/anon/authenticated, granted to `service_role` only.

### Runtime

- Accept flow uses the admin client on the documented invitation-accept exception path; `switch_active_tenant` (definer RPC) sets the active-tenant pointer; memberships are insert-only (suspended/removed rows rejected, never revived).
- S2S acceptance mints the new user's session via the proven PAT-exchange minting path; persona/race state is parameter-scoped (no module-level mutable state in the Worker).

### API surface

- New: `GET/POST /api/tenants/:tenantId/sub-tenants`, `PATCH /api/sub-tenants/:id`, `GET /api/sub-tenants/:id/members`, `GET/POST/PATCH/DELETE` tenant-role definitions, registration-link management, public `lookup`/`accept`. All new surfaces guard via `requireTenantMember`/`requireTenantRole`; public endpoints are per-IP rate-limited and kill-switch-gated.
- No existing endpoint contract changed (apiTokens/session mint is additive).

## Gaps / follow-ups

- **Phase D (entry grants)** — not implemented; per-entity rollout with separate change records.
- **Plugin UI** — organization-panel sections (sub-tenant management, link generator) live in the PluraDash repo (D18); not part of this core change.
- **Migrations not yet applied to a live dev DB** (no local Supabase in this environment); SQL is idempotent and order-validated by `tests/coreMigrations.test.mjs`, but live-DB verification (double-run, trigger behaviour) remains to be executed at deploy time.
- Contract promotion into `specs/auth/`/`specs/platform/` planned together with Phase D's change record.

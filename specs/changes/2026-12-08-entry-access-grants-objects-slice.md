# 2026-12-08 — Entry Access Grants: Substrate + Objects Slice (Chunk 1.5 Phase D, slice 1)

Implementation of Phase D (atomic per-entry access control) of [`specs/plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md) — **first rollout slice per the plan's entity-by-entity rule (objects first)**. Subsequent slices: pages/forms/page_schemas/llm_specs RLS arms, products/events projection grants.

## Summary

- **Substrate (`202612080003_entry_access_grants.sql`):** `public.entry_access_grants` — `(entry_type, entry_id)` × grantee (`tenant` | `tenant_role` | `user` | `sub_tenant`) × permission (`read` | `write`). First slice covers the five entities with clean `tenant_id` ownership (`object`, `page`, `form`, `page_schema`, `llm_spec`); products/events (serial-id ownership model) extend the type constraint in their slice. `manage` is never grantable (check: own-tenant only — grants are leashes, not transfers); `write` implies `read` (helper-level). Integrity triggers: entry validation + tenant stamping per type, **CI-18** refusal for system-projected objects (`source_product_id` set), **D19** policy-binding integrity (a grant can never bind another tenant's `object_role_policies` UUID), grantee-role integrity (no silent dead grants — `tenant_role` grantees must reference an existing definition). RLS: owning-tenant admin manages; grantees read grants about themselves (why-do-I-have-access). Audit trail.
- **Helpers:** `has_entry_grant(type, id, permission)` — the single predicate all enforcement points add as an OR arm (K15 additive); revocation/expiry enforced inside the helper (zero cron). `my_entry_grant_policy(type, id)` — bound field-projection policy of the caller's best live grant (null when any matching grant is unbound → most-permissive). `project_object_data_by_policy(data, policy_id)` — D19 projection through a bound owning-tenant policy.
- **Objects enforcement (`202612080004_entry_grant_object_enforcement.sql`, CI-17):** grants are enforced **RPC-level only** — table `SELECT` on `objects` stays staff-tier (no RLS policy touched). `get_object`: scope failure falls back to a live `read` grant on a **published** object (never drafts; `api_enabled` not required for an explicit share); projection via bound policy or full data. `patch_object`: scope failure falls back to a live `write` grant; write authorization through the bound policy's `write_paths` (full when unbound); response projection mirrors the read rules. `list_objects_for_caller`: grant arm for published rows (not filtered by the caller's sub-tenant claim — the grant row itself is scope-specific); scope-first projection ordering so a same-tenant staff caller is never narrowed by a coincidental bound grant.
- **API (`api/routes/entryGrants.ts`):** admin grant CRUD (`GET/POST /api/entries/:type/:id/grants`, `DELETE /api/entry-grants/:id` soft-revoke), grant-target picker (role definitions + sub-tenants of the owning tenant); trigger errors mapped to clean 4xx; `manage` never grantable via the route.
- **Dashboard (objects first):** `EntryGrantsPanel` in the Object editor's "Zugriff & Status" card — grants list, create dialog (recipient type/permission/target/optional field-policy + expiry), revoke; German copy.

## Files Added

- `migrations/202612080003_entry_access_grants.sql`
- `migrations/202612080004_entry_grant_object_enforcement.sql`
- `api/routes/entryGrants.ts`
- `src/services/entryGrantsService.ts`
- `src/components/objects/EntryGrantsPanel.tsx`
- `tests/entryGrants.test.mjs`

## Files Changed

- `scripts/lib/migration-order.mjs` (two entries above the repair-RPC tail)
- `api/index.ts` (route mounting)
- `src/pages/ObjectEditor.tsx` (grants panel wiring)
- `specs/plans/tenant-roles-and-self-service-registration.md`, `specs/plans/README.md`

## Impact analysis

### Database

- Two additive idempotent migrations; no existing table altered (the objects RPCs are `CREATE OR REPLACE` re-issues of the `202612010005` bodies with grant arms added; pointer helpers and `caller_object_role_policy` reused unchanged).
- RLS on the new tables is self-contained; no existing policy modified — **CI-14 holds by construction**: with zero grants, `has_entry_grant` is false everywhere and the object RPCs behave byte-identically to the `202612010005` definitions.
- Grant liveness (revoked/expired) is evaluated inside `has_entry_grant`/`my_entry_grant_policy` — instant cut-off, no cron.

### Runtime

- Admin-client rule per K7 untouched: grant CRUD uses the user client (RLS-enforced); no new admin-client exceptions.
- `patch_object` grant path reuses the same pointer-security checks (`_json_pointer_segments`, dual move/copy validation, no dynamic SQL).

### API surface

- New routes only; no existing endpoint contract changed.

## Gaps / follow-ups

- **RLS OR arms for pages/forms/page_schemas/llm_specs** — next slice (submission endpoints never gated, CI-15).
- **Products/events projection grants** — projection trigger copy-on-sync + manual-edit refusal on projected grant rows (CI-18 already blocks manual grants on projected objects).
- **Migrations not applied to a live dev DB** in this environment — double-run + trigger verification at deploy time (same caveat as the Phase B0/C/B record).
- Grant-target UX for cross-tenant grants currently takes raw workspace/user UUIDs; resolving friendly names is a follow-up dashboard concern.

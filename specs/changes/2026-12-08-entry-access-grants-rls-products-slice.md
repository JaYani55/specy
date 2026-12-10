# 2026-12-08 — Entry Access Grants: RLS Arms + Products/Events Slice (Chunk 1.5 Phase D, slices 2–4)

Completes Phase D of [`specs/plans/tenant-roles-and-self-service-registration.md`](../plans/tenant-roles-and-self-service-registration.md). Slice 1 (substrate + objects, record: [`2026-12-08-entry-access-grants-objects-slice.md`](2026-12-08-entry-access-grants-objects-slice.md)) shipped the table, helpers and object RPC enforcement; this record covers the remaining entity integration.

## Summary

- **RLS grant arms (`202612080005_entry_grant_rls_arms.sql`)** — additive OR arms (K15) on the current shipped policy bodies:
  - `pages` / `page_schemas`: select arm `has_entry_grant(..., 'read')`, update arm `has_entry_grant(..., 'write')` (using + with check); published/anon rules and `api_token_required` closures preserved verbatim (CI-14); **anon policies untouched**.
  - `forms`: select + update arms; **`forms_answers` gains only a read arm** — a form `read` grant covers its answers; submission INSERT policies deliberately untouched (**CI-15**).
  - `llm_specs`: select + update arms guarded by `tenant_id is not null` — global/system specs stay outside the grant system (**CI-7**).
  - Cross-tenant semantics unchanged: a grant lets the grantee's principals touch exactly that entry — no membership side effects (CI-13).
- **Products/events (`202612080006_entry_grant_products_events.sql`)**:
  - Substrate: `entry_type` widened to the full plan list; `product` grants address the serial product id via the new `entry_external_id bigint` column (`entry_id` nullable for product rows; key-shape check constraint); uniqueness index rebuilt over both key columns; entry-validation trigger covers both new types.
  - Helpers: `has_product_grant(product_id, permission)` / `my_product_grant_policy(product_id)` (same semantics as the uuid-keyed pair).
  - RLS read arms on `mentorbooking_products` (via `has_product_grant`) and `mentorbooking_events` (via `has_entry_grant('event', …)`); ownership/membership branches preserved.
  - **Projection copy-on-sync (CI-18):** `sync_object_grants_from_product()` replaces the projected object's grant rows with copies of the product's **live** grants (grantee + permission + bound policy + expiry copied; `granted_by` cleared; dead-role sources skipped). Wired into `sync_product_object` (after the upsert; grant cleanup on the product-deleted path runs **before** the object row disappears) and into an AFTER trigger on `entry_access_grants` so grant revocations propagate without touching the product row; object-row copies don't re-trigger (no recursion).
- **API/dashboard:** `api/routes/entryGrants.ts` and the service accept the full entry-type list (product addressed by serial id); grant-targets resolve the physical table per type.

## Files Added

- `migrations/202612080005_entry_grant_rls_arms.sql`
- `migrations/202612080006_entry_grant_products_events.sql`
- `tests/entryGrantsRlsProducts.test.mjs`
- `specs/auth/entry-access-grants.md` (shipped contract promotion)

## Files Changed

- `scripts/lib/migration-order.mjs` (two entries above the repair-RPC tail)
- `api/routes/entryGrants.ts` (full entry-type list, serial-id products)
- `src/services/entryGrantsService.ts` (entry types)
- `specs/auth/README.md`, `specs/plans/tenant-roles-and-self-service-registration.md`, `specs/plans/README.md`

## Impact analysis

### Database

- Two additive idempotent migrations. RLS policy re-issues carry the current shipped bodies (202612070001 / 202606200001 / 202605240003) plus the OR arm — with zero grants, behaviour is byte-identical (CI-14).
- The `sync_product_object` re-issue keeps the 202610040005 body verbatim except for the grant cleanup/mirroring calls (projection pipeline contract unchanged; CI-10 trigger firing and version bump untouched).
- Grant-liveness evaluation stays in-helper; no cron.

### Runtime

- No new admin-client exceptions (K7); all enforcement is Postgres-side.

### API surface

- Route widens its entry-type coverage; no existing contract changed.

## Shipped contract

[`specs/auth/entry-access-grants.md`](../auth/entry-access-grants.md) — authoritative per-entry grant model, helper signatures, entity enforcement points and invariants (CI-13 through CI-18).

## Remaining (out of Phase D scope)

- Organization-panel UI (sub-tenant management + link generator) — plugin repo (D18).
- Live-DB verification of all six new migrations at deploy time.

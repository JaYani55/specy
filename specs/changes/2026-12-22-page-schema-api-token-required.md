# 2026-12-22 — page_schemas.api_token_required column repair

## Summary

`page_schemas.api_token_required` was referenced by application code but never
created by any migration, causing PostgREST `SQLSTATE 42703` ("column
page_schemas.api_token_required does not exist") on every public schema lookup
by `api_slug`. The publish-token rollout (`202612010007_rls_hard_tenancy_cutover.sql`)
added the flag to `pages`, `objects` and `forms` — `page_schemas` was missed.

The failing statement originated from the schema spec endpoints
(`api/routes/schemas.ts` → `api/lib/schemaLookup.ts` `resolvePublicSchema`),
whose select list includes `api_token_required`; PostgREST builds the SELECT
from that list and fails at parse time before RLS applies.

## Files Added

- `migrations/202612220002_page_schema_api_token_required.sql` — idempotent
  `alter table public.page_schemas add column if not exists api_token_required
  boolean not null default false;`

## Files Changed

- `scripts/lib/migration-order.mjs` — registered the new migration after
  `202612220001_tenant_owner_transfer.sql` (must stay above the
  repair-catalogue entry, which is pinned as the last element of
  `MIGRATION_ORDER_CORE`).

## Impact Analysis

- **Database**: adds one boolean NOT NULL DEFAULT false column to
  `public.page_schemas`. No data backfill needed — the default (not
  token-gated) matches the historical behavior of every existing row. Idempotent
  (`if not exists`), safe on databases where the column already exists and on
  fresh setups (the migration runner applies it in order).
- **Runtime**: after applying the migration, PostgREST schema lookups
  (`resolvePublicSchema`) parse again; the visibility matrix
  (`api/lib/entityVisibility.ts`) reads a real column instead of failing.
  No behavior change for existing rows (all default to `false` = not
  token-gated).
- **API surface**: public spec endpoints (`/api/schemas/...`) stop returning
  500/database errors on schema resolution; no route or contract changes.

## Verification

- `npm test` — 851 passing, including `tests/coreMigrations.test.mjs`
  (order/existence/dependency gates for the new entry) and the existing
  `api_token_required` wiring contracts (`tests/rbacRework.test.mjs`,
  `tests/entityVisibility.test.mjs`, `tests/objectDatastreams.test.mjs`).

-- Adds the publish-token flag to page_schemas.
--
-- 202612010007_rls_hard_tenancy_cutover.sql introduced the api_token_required
-- column and the publish-token closure for pages, objects and forms — but
-- missed page_schemas. The schema spec endpoints select the column on every
-- public lookup (api/routes/schemas.ts via api/lib/schemaLookup.ts) and the
-- visibility matrix reads it per schema (api/lib/entityVisibility.ts), so
-- PostgREST failed with SQLSTATE 42703 ("column page_schemas.api_token_required
-- does not exist") on every database that had already applied the cutover.
--
-- Idempotent: safe to re-run on databases where the column already exists.

alter table public.page_schemas
  add column if not exists api_token_required boolean not null default false;

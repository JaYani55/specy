-- 202612010008_frontend_publish_tokens.sql
-- RBAC Rework Phase C (specs/plans/rbac-rework.md §4 Phase C item 9).
--
-- OPT-IN, ADDITIVE ONLY (CI-9): api_token_required defaults to false on every
-- existing row (columns were added by 202612010007); no existing route,
-- policy, share page, or consumer changes behavior until a tenant admin
-- explicitly enables the flag on a resource. No token is ever generated for a
-- resource that does not opt in — existing publish flows complete exactly as
-- before. Downmigration: migrations/down/202612010008_frontend_publish_tokens.sql
-- drops the table (the columns are dropped by the 007 downmigration).
--
-- public.frontend_publish_tokens: hashed bearer tokens for published frontend
-- content. Crypto pattern as PATs — raw value shown once, SHA-256 stored.
-- RLS: tenant admin manages, members read metadata only (never the hash).
--
-- Idempotent.

create table if not exists public.frontend_publish_tokens (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  label text not null,
  -- surfaces ⊆ {pages, objects, forms}
  surfaces text[] not null default '{}'::text[]
    constraint frontend_publish_tokens_surfaces_check
    check (surfaces <@ array['pages'::text, 'objects'::text, 'forms'::text] and cardinality(surfaces) > 0),
  -- optional per-resource scope (schema/object/form ids)
  resource_ids uuid[] null,
  token_hash text not null unique,
  prefix text not null,
  expires_at timestamptz null,
  revoked_at timestamptz null,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint frontend_publish_tokens_pkey primary key (id),
  constraint frontend_publish_tokens_label_check check (length(trim(label)) > 0)
) tablespace pg_default;

create index if not exists idx_frontend_publish_tokens_tenant
  on public.frontend_publish_tokens (tenant_id) tablespace pg_default;

alter table public.frontend_publish_tokens enable row level security;

drop policy if exists "tenant_admin_select_frontend_publish_tokens" on public.frontend_publish_tokens;
create policy "tenant_admin_select_frontend_publish_tokens"
  on public.frontend_publish_tokens
  for select
  to authenticated
  using (public.is_tenant_member(tenant_id));

drop policy if exists "tenant_admin_insert_frontend_publish_tokens" on public.frontend_publish_tokens;
create policy "tenant_admin_insert_frontend_publish_tokens"
  on public.frontend_publish_tokens
  for insert
  to authenticated
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_update_frontend_publish_tokens" on public.frontend_publish_tokens;
create policy "tenant_admin_update_frontend_publish_tokens"
  on public.frontend_publish_tokens
  for update
  to authenticated
  using (public.is_tenant_admin(tenant_id))
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_delete_frontend_publish_tokens" on public.frontend_publish_tokens;
create policy "tenant_admin_delete_frontend_publish_tokens"
  on public.frontend_publish_tokens
  for delete
  to authenticated
  using (public.is_tenant_admin(tenant_id));

comment on table public.frontend_publish_tokens is
  'Opt-in bearer tokens gating public API reads of flagged pages/objects/forms (api_token_required). Raw value shown once at creation; only the SHA-256 hash is stored. Read-only gate — public form submission endpoints are never token-gated.';

-- 202612080002_tenant_registration_links.sql
--
-- Tenant registration links (Phase B of
-- specs/plans/tenant-roles-and-self-service-registration.md).
--
-- tenant-admin-activated single-/limited-use links that onboard new users as
-- sub-tenants of the workspace (Chunk 1.5). MUST run AFTER
-- 202612080001_tenant_role_definitions.sql: link tenant_roles are validated
-- against the definitions (validation trigger fires on insert).
--
-- Data model (plan §3.1):
--   * sub_tenant_id NULL = per-registration mode (each acceptance creates a new
--     sub_tenants row); a concrete sub_tenant_id = fixed mode (registrants join
--     that sub-tenant) — decision D15.
--   * token: 32-byte raw value shown once (prefix trl_), SHA-256-only storage
--     (K12 — hardened invitation lifecycle pattern).
--   * status ∈ {active, revoked}; expiry via expires_at (lazy, evaluated at
--     lookup/accept).
--   * RLS: tenant admins manage; members read METADATA only (column grants
--     exclude token_hash); public reads nothing (lookup is token-hash based).
--   * Atomic consumption RPC public.consume_tenant_registration_link — the
--     over-acceptance guard (concurrent accepts ≤ max_registrations), service
--     role only.
--   * Audit trigger → tenant_registration_links_audit (pattern:
--     tenant_support_grants_audit).
--
-- Idempotent: IF NOT EXISTS / DROP TRIGGER IF EXISTS / CREATE OR REPLACE.

-- ─── 1. Table ────────────────────────────────────────────────────────────────

create table if not exists public.tenant_registration_links (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  sub_tenant_id uuid null references public.sub_tenants(id) on delete set null,
  label text not null,
  token_hash text not null,
  status text not null default 'active'
    constraint tenant_registration_links_status_check
    check ((status)::text = any (array['active'::text, 'revoked'::text])),
  tenant_roles text[] not null default '{}',
  max_registrations int null
    constraint tenant_registration_links_max_registrations_check check (max_registrations > 0),
  registration_count int not null default 0,
  expires_at timestamptz null,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint tenant_registration_links_pkey primary key (id),
  constraint tenant_registration_links_label_empty_check check (length(trim(label)) > 0)
);

create unique index if not exists tenant_registration_links_token_hash_key
  on public.tenant_registration_links (token_hash);

create index if not exists idx_tenant_registration_links_tenant
  on public.tenant_registration_links (tenant_id);

drop trigger if exists set_tenant_registration_links_updated_at on public.tenant_registration_links;
create trigger set_tenant_registration_links_updated_at
  before update on public.tenant_registration_links
  for each row
  execute function public.set_current_timestamp_updated_at();

-- Case-insensitive label uniqueness per tenant (plan §3.1).
drop index if exists tenant_registration_links_tenant_label_lower_key;
create unique index if not exists tenant_registration_links_tenant_label_lower_key
  on public.tenant_registration_links (tenant_id, lower(label));

-- ─── 2. RLS ──────────────────────────────────────────────────────────────────

alter table public.tenant_registration_links enable row level security;

-- Tenant admins manage own-tenant links.
drop policy if exists "tenant_admin_manage_tenant_registration_links" on public.tenant_registration_links;
create policy "tenant_admin_manage_tenant_registration_links"
  on public.tenant_registration_links
  for all
  to authenticated
  using (public.is_tenant_admin(tenant_id))
  with check (public.is_tenant_admin(tenant_id));

-- Members read metadata (row visibility) — token_hash is stripped by column
-- grants below, so no member can ever read a link secret.
drop policy if exists "tenant_member_select_tenant_registration_links" on public.tenant_registration_links;
create policy "tenant_member_select_tenant_registration_links"
  on public.tenant_registration_links
  for select
  to authenticated
  using (public.is_tenant_member(tenant_id));

-- Column-level grants: authenticated users may read metadata only. The token
-- hash is reachable exclusively by the service role (accept/lookup routes).
revoke select (token_hash) on public.tenant_registration_links from authenticated;
revoke insert, update, delete on public.tenant_registration_links from anon;
revoke select (token_hash) on public.tenant_registration_links from anon;

-- ─── 3. Audit ────────────────────────────────────────────────────────────────

create table if not exists public.tenant_registration_links_audit (
  id uuid not null default gen_random_uuid(),
  link_id uuid not null,
  action text not null,
  actor_user_id uuid null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint tenant_registration_links_audit_pkey primary key (id)
) tablespace pg_default;

alter table public.tenant_registration_links_audit enable row level security;

drop policy if exists "tenant_admin_select_tenant_registration_links_audit" on public.tenant_registration_links_audit;
create policy "tenant_admin_select_tenant_registration_links_audit"
  on public.tenant_registration_links_audit
  for select
  to authenticated
  using (
    exists (
      select 1 from public.tenant_registration_links l
      where l.id = tenant_registration_links_audit.link_id
        and public.is_tenant_admin(l.tenant_id)
    )
  );

create or replace function public.tenant_registration_links_audit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.tenant_registration_links_audit (link_id, action, actor_user_id, details)
    values (new.id, 'create', new.created_by,
            jsonb_build_object('tenant_id', new.tenant_id, 'sub_tenant_id', new.sub_tenant_id,
                               'tenant_roles', new.tenant_roles, 'max_registrations', new.max_registrations,
                               'expires_at', new.expires_at));
    return new;
  elsif tg_op = 'UPDATE' then
    if new.status = 'revoked' and old.status <> 'revoked' then
      insert into public.tenant_registration_links_audit (link_id, action, actor_user_id, details)
      values (new.id, 'revoke', public.current_user_id(), '{}'::jsonb);
    end if;
    return new;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists trg_tenant_registration_links_audit on public.tenant_registration_links;
create trigger trg_tenant_registration_links_audit
  after insert or update on public.tenant_registration_links
  for each row
  execute function public.tenant_registration_links_audit_trigger();

-- ─── 4. Atomic consumption RPC (over-acceptance guard) ───────────────────────

-- Validates status/expiry/uses-remaining and atomically increments
-- registration_count. Returns the link row for the accept flow. Stale/expired
-- links are a no-op (null). Service role only — the route layer is public, so
-- the RPC must never be reachable unauthenticated.
create or replace function public.consume_tenant_registration_link(p_token_hash text)
returns public.tenant_registration_links
language sql
volatile
security definer
set search_path = public
as $$
  update public.tenant_registration_links l
  set registration_count = l.registration_count + 1
  where l.token_hash = p_token_hash
    and l.status = 'active'
    and (l.expires_at is null or l.expires_at > now())
    and (l.max_registrations is null or l.registration_count < l.max_registrations)
  returning l;
$$;

revoke execute on function public.consume_tenant_registration_link(text) from public;
revoke execute on function public.consume_tenant_registration_link(text) from anon;
revoke execute on function public.consume_tenant_registration_link(text) from authenticated;
grant execute on function public.consume_tenant_registration_link(text) to service_role;

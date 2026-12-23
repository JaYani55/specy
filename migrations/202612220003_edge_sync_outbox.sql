-- 202612220003_edge_sync_outbox.sql
--
-- Generic entity-change outbox (plan: specs/plans/managed-edge-dbs-content-sync.md
-- §3.4 — Phase 3, emission half).
--
-- Why a trigger-based outbox for EVERY entity (not just the PostgREST paths):
--   * pages writes come from the SPA directly via PostgREST (no API route to
--     enqueue in).
--   * objects are mutated by patch_object RPC and admin paths beyond the
--     /api/objects routes.
--   * object_role_policies has no core CRUD route at all (direct PostgREST).
--   * delete_sub_tenant() deletes the sub_tenants row — an AFTER DELETE
--     trigger catches both content modes (the 'reassign' path already fires
--     the pages/objects UPDATE triggers, which re-sync moved rows at root).
-- Uniform trigger emission means no API route can forget to enqueue
-- (invariant ED-9); duplicate events are harmless (version-guarded consumer).
--
-- Drain: the Worker's own cron trigger (every minute) claims rows with
-- FOR UPDATE SKIP LOCKED and enqueues onto the core-owned Cloudflare Queue.
-- (C-11 correction: pg_cron+pg_net stays the pattern for EDGE FUNCTIONS,
-- which cannot run cron; the Worker can — and needs no URL/secret config.)
--
-- Idempotent: IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS.

-- ─── 1. Outbox table ─────────────────────────────────────────────────────────

create table if not exists public.edge_sync_outbox (
  id         bigint generated always as identity primary key,
  message    jsonb not null,
  created_at timestamptz not null default now(),
  claimed_at timestamptz null,
  sent_at    timestamptz null
);

create index if not exists idx_edge_sync_outbox_pending
  on public.edge_sync_outbox (id) where sent_at is null;

-- ─── 1b. RLS ────────────────────────────────────────────────────────────────
-- The outbox is drained exclusively by the Worker's service-role client
-- (RLS bypasses it). Authenticated dashboard users get read-only visibility:
-- super-admins see everything; a workspace admin (Edge-DB owner) sees the
-- sync events of their own workspace. No write policies — writes happen only
-- through the service role, so the tenant-admin visibility is strictly
-- read-only. The tenantId regex guard keeps malformed/empty tenantId values
-- (trigger uses coalesce(..., '')) from raising on the uuid cast inside the
-- policy expression.

alter table public.edge_sync_outbox enable row level security;

drop policy if exists edge_sync_outbox_super_admin_select on public.edge_sync_outbox;
create policy edge_sync_outbox_super_admin_select
  on public.edge_sync_outbox
  for select
  to authenticated
  using (public.is_super_admin());

drop policy if exists edge_sync_outbox_tenant_admin_select on public.edge_sync_outbox;
create policy edge_sync_outbox_tenant_admin_select
  on public.edge_sync_outbox
  for select
  to authenticated
  using (
    message->>'tenantId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_tenant_admin((message->>'tenantId')::uuid)
  );

-- ─── 2. Claim / mark RPCs (atomic claim via FOR UPDATE SKIP LOCKED) ─────────

create or replace function public.claim_edge_sync_outbox(p_limit integer default 100)
returns table (id bigint, message jsonb)
language sql
volatile
as $$
  -- Reclaim rows whose drain died post-claim (older than 5 minutes) so no
  -- edit is ever lost; sent rows older than a day are pruned here too.
  with cleaned as (
    delete from public.edge_sync_outbox
    where sent_at is not null and sent_at < now() - interval '1 day'
    returning 1
  )
  update public.edge_sync_outbox o
  set claimed_at = now()
  where o.id in (
    select c.id
    from public.edge_sync_outbox c
    where c.sent_at is null
      and (c.claimed_at is null or c.claimed_at < now() - interval '5 minutes')
    order by c.id
    limit greatest(p_limit, 1)
    for update skip locked
  )
  returning o.id, o.message;
$$;

create or replace function public.mark_edge_sync_outbox_sent(p_ids bigint[])
returns void
language sql
volatile
as $$
  update public.edge_sync_outbox
  set sent_at = now()
  where id = any (p_ids) and sent_at is null;
$$;

-- ─── 3. Entity triggers (pages / objects) ───────────────────────────────────

create or replace function public.edge_sync_entity_event()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_entity_type text := TG_ARGV[0];
  v_row record;
  v_version bigint;
begin
  v_row := case when TG_OP = 'DELETE' then OLD else NEW end;

  -- Pages carry no version column; epoch seconds of updated_at are monotonic
  -- per row and satisfy the consumer's version guard. Objects have a real
  -- version bigint. Deleted rows use 0 (the consumer deletes the D1 mirror
  -- when the Postgres row is gone regardless of version).
  -- ⚠ POLYMORPHIC FIELD ACCESS: the version field MUST be read via JSON
  -- extraction, NOT `v_row.version` — plpgsql resolves record field
  -- references at PLAN time against the record's tuple descriptor, so a
  -- CASE guard does NOT protect the branch (pages trigger → 42703 "record
  -- v_row has no field version" on every page write). to_jsonb(v_row)
  -- resolves the field at RUNTIME on either record shape.
  v_version := case
    when TG_OP = 'DELETE' then 0
    when v_entity_type = 'object' then coalesce((to_jsonb(v_row)->>'version')::bigint, 0)
    else coalesce(extract(epoch from v_row.updated_at)::bigint, 0)
  end;

  insert into public.edge_sync_outbox (message)
  values (jsonb_build_object(
    'type', 'edge.sync.entity',
    'tenantId', coalesce(v_row.tenant_id::text, ''),
    'entityType', v_entity_type,
    'entityId', v_row.id::text,
    'version', v_version
  ));

  return null;
end;
$$;

drop trigger if exists trg_edge_sync_pages on public.pages;
create trigger trg_edge_sync_pages
  after insert or update or delete on public.pages
  for each row execute function public.edge_sync_entity_event('page');

drop trigger if exists trg_edge_sync_objects on public.objects;
create trigger trg_edge_sync_objects
  after insert or update or delete on public.objects
  for each row execute function public.edge_sync_entity_event('object');

-- ─── 4. Grant triggers (entry_access_grants — page/object rows only) ────────

create or replace function public.edge_sync_grant_event()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_row record;
  v_entry_type text;
  v_entity_id text;
  v_tenant_id text;
  v_version bigint;
begin
  v_row := case when TG_OP = 'DELETE' then OLD else NEW end;
  v_entry_type := v_row.entry_type;

  -- Only the entity types the Edge-DB mirror carries.
  if v_entry_type not in ('page', 'object') then
    return null;
  end if;

  v_entity_id := v_row.entry_id::text;
  v_tenant_id := coalesce(v_row.tenant_id::text, '');

  select coalesce(extract(epoch from max(updated_at))::bigint, 0)
    into v_version
    from public.entry_access_grants
    where entry_type = v_entry_type and entry_id = v_row.entry_id;

  insert into public.edge_sync_outbox (message)
  values (jsonb_build_object(
    'type', 'edge.sync.grant',
    'tenantId', v_tenant_id,
    'entityType', v_entry_type,
    'entityId', v_entity_id,
    'version', coalesce(v_version, 0)
  ));

  return null;
end;
$$;

drop trigger if exists trg_edge_sync_grants on public.entry_access_grants;
create trigger trg_edge_sync_grants
  after insert or update or delete on public.entry_access_grants
  for each row execute function public.edge_sync_grant_event();

-- ─── 5. Policy triggers (object_role_policies — read-path mirror) ────────────

create or replace function public.edge_sync_policy_event()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_row record;
begin
  v_row := case when TG_OP = 'DELETE' then OLD else NEW end;

  insert into public.edge_sync_outbox (message)
  values (jsonb_build_object(
    'type', 'edge.sync.policy',
    'tenantId', coalesce(v_row.tenant_id::text, ''),
    'scopeKey', coalesce(v_row.sub_tenant_id::text, ''),
    'roleName', v_row.role_name
  ));

  return null;
end;
$$;

drop trigger if exists trg_edge_sync_policies on public.object_role_policies;
create trigger trg_edge_sync_policies
  after insert or update or delete on public.object_role_policies
  for each row execute function public.edge_sync_policy_event();

-- ─── 6. Sub-tenant purge trigger ─────────────────────────────────────────────
-- delete_sub_tenant() reassign-mode already fires the pages/objects UPDATE
-- triggers (moved rows re-sync at root); the purge event removes the deleted
-- sub-workspace's remaining mirror rows and grants from every Edge-DB.

create or replace function public.edge_sync_sub_tenant_purge_event()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  insert into public.edge_sync_outbox (message)
  values (jsonb_build_object(
    'type', 'edge.sync.sub_tenant_purge',
    'tenantId', coalesce(OLD.tenant_id::text, ''),
    'subTenantId', OLD.id::text,
    'contentMode', 'delete'
  ));
  return null;
end;
$$;

drop trigger if exists trg_edge_sync_sub_tenant_purge on public.sub_tenants;
create trigger trg_edge_sync_sub_tenant_purge
  after delete on public.sub_tenants
  for each row execute function public.edge_sync_sub_tenant_purge_event();

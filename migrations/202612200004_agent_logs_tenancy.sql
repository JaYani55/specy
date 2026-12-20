-- 202612200004_agent_logs_tenancy.sql
-- Tenant attribution for public.agent_logs — the follow-up promised by
-- 202610200001_agent_logs_support_rls.sql ("Tenancy for logging is a
-- deliberate follow-up").
--
-- Every log row is attributed to the workspace (tenant) whose objects it
-- touched: schema-scoped requests inherit page_schemas.tenant_id, other
-- requests fall back to the verified caller's active/default workspace
-- (public.current_tenant_id(), resolved by the agentLogger middleware).
--
-- Read access is then workspace-scoped at the database layer:
--   - super-admin sees all rows (platform operator)
--   - active tenant members see the rows of their workspace(s)
--   - support keeps its own-user scope (user_id = auth.uid())
-- Anonymous insert stays (the logging middleware writes via the publishable
-- key); delete remains super-admin / support-own (unchanged policies).

-- ─── 1. Column + index ──────────────────────────────────────────────────────

alter table public.agent_logs
  add column if not exists tenant_id uuid null references public.tenants(id) on delete set null;

create index if not exists idx_agent_logs_tenant_created_at
  on public.agent_logs (tenant_id, created_at desc);

-- ─── 2. Backfill (best-effort, priority-ordered) ────────────────────────────
-- 1) via the referenced schema row
update public.agent_logs al
set tenant_id = ps.tenant_id
from public.page_schemas ps
where al.tenant_id is null
  and al.schema_id = ps.id
  and ps.tenant_id is not null;

-- 2) via an unambiguous api_slug match
update public.agent_logs al
set tenant_id = ps.tenant_id
from public.page_schemas ps
where al.tenant_id is null
  and al.schema_id is null
  and al.schema_slug is not null
  and ps.api_slug = al.schema_slug
  and ps.tenant_id is not null;

-- 3) via a slug match (oldest schema wins on ambiguity)
update public.agent_logs al
set tenant_id = (
  select ps.tenant_id
  from public.page_schemas ps
  where ps.slug = al.schema_slug
    and ps.tenant_id is not null
  order by ps.created_at asc
  limit 1
)
where al.tenant_id is null
  and al.schema_id is null
  and al.schema_slug is not null;

-- 4) via the requesting user's default workspace
update public.agent_logs al
set tenant_id = public.default_tenant_for_user(al.user_id)
where al.tenant_id is null
  and al.user_id is not null;

-- ─── 3. RLS: workspace-scoped reads ────────────────────────────────────────
-- Replaces super_admin_select_agent_logs (agent_logs_hardening.sql) and
-- support_select_agent_logs (202610200001) with one policy that also lets
-- workspace members read their own workspace's rows. is_tenant_member() is
-- the expiry-enforcing helper (202612010006) and defaults its second
-- argument to public.current_user_id().

drop policy if exists "super_admin_select_agent_logs" on public.agent_logs;
drop policy if exists "support_select_agent_logs" on public.agent_logs;

create policy "tenant_scoped_select_agent_logs"
  on public.agent_logs
  for select
  to authenticated
  using (
    public.is_super_admin()
    or (
      tenant_id is not null
      and public.is_tenant_member(tenant_id)
    )
    or (
      public.is_support()
      and user_id = auth.uid()
    )
  );

-- Delete policies stay unchanged: super_admin_delete_agent_logs (any row) and
-- support_delete_agent_logs (own rows). Regular users cannot delete logs.

comment on table public.agent_logs is
  'Operational logs for API and MCP requests, workspace-attributed via tenant_id. Anonymous insert only; super-admin sees all; active tenant members see their workspace''s rows; support retrieves/deletes own entries (user_id-scoped).';
comment on column public.agent_logs.tenant_id is
  'Workspace attribution: tenant of the touched page schema (schema_id/schema_slug lookup), else the verified caller''s active/default workspace. Rows without any attribution are only visible to super-admin/support-own.';

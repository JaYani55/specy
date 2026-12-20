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
-- Read access stays a paid-tier feature requiring the support claim:
--   - super-admin sees all rows (platform operator)
--   - support sees its own entries (user_id = auth.uid())
--   - other roles have no select policy — logging is not part of their tier
--     (mirrored by the /admin/api note that detailed logging control is part
--     of a paid tier)
-- The tenant_id attribution remains useful for super-admin cross-tenant
-- filtering; workspace membership alone never grants log visibility.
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

-- ─── 3. RLS: support-claim-gated reads ─────────────────────────────────────
-- Replaces super_admin_select_agent_logs (agent_logs_hardening.sql) and
-- support_select_agent_logs (202610200001) with one equivalent union policy.
-- Visibility requires the support claim (paid tier) or the super-admin
-- platform role — workspace membership alone never grants log access.

drop policy if exists "super_admin_select_agent_logs" on public.agent_logs;
drop policy if exists "support_select_agent_logs" on public.agent_logs;

create policy "support_claim_select_agent_logs"
  on public.agent_logs
  for select
  to authenticated
  using (
    public.is_super_admin()
    or (
      public.is_support()
      and user_id = auth.uid()
    )
  );

-- Delete policies stay unchanged: super_admin_delete_agent_logs (any row) and
-- support_delete_agent_logs (own rows). Regular users cannot delete logs.

comment on table public.agent_logs is
  'Operational logs for API and MCP requests, workspace-attributed via tenant_id. Anonymous insert only; reading requires the support claim (paid tier) or super-admin: super-admin sees all, support retrieves/deletes own entries (user_id-scoped).';
comment on column public.agent_logs.tenant_id is
  'Workspace attribution: tenant of the touched page schema (schema_id/schema_slug lookup), else the verified caller''s active/default workspace. Attribution aids super-admin cross-tenant filtering; it does not widen read access beyond support/super-admin.';

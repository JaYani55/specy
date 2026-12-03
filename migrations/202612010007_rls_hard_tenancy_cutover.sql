-- 202612010007_rls_hard_tenancy_cutover.sql
-- RBAC Rework Phase C (specs/plans/rbac-rework.md §4 Phase C item 8) — the
-- LAST content-RLS change. Must run AFTER 202612010006_tenant_support_grants
-- so super-admins can self-grant memberships before implicit reach is stripped.
--
-- What is stripped:
--   * is_super_admin() / global is_content_admin() reach from the shared
--     access helpers (can_access_owned_row, can_insert_owned_row,
--     can_access_tenant_scope) — tenant access flows exclusively through
--     ownership + membership checks.
--   * The is_super_admin() arm of the webhook subscription policies (the
--     is_support() arm is preserved VERBATIM per D10).
--
-- What is preserved (CI-7 / D10):
--   * ALL is_support() policies (202609090002_support_role_core_rls.sql, KB,
--     logs, tenant storage, PluraDash settings) and requireAnyJwtRole gates —
--     the support role is the central paid-service entitlement claim and a
--     documented global-role exception.
--   * System-owned (owner_user_id IS NULL) management arms gated by
--     is_super_admin() — system rows are platform surface, not tenant content
--     (mirrors the global llm_specs treatment); a self-granted membership
--     cannot replace them because memberships are tenant-scoped.
--   * System-owned page_schemas visibility for all authenticated
--     (202606200001 lesson), global llm_specs read (published + is_public),
--     anon published surfaces, platform tables already locked to super-admin.
--
-- Publish-token closure (item 8/9 bridge): the api_token_required column is
-- added HERE (the RLS narrowing depends on it); the token table + routes land
-- in 202612010008. `AND NOT api_token_required` is added to the anon policies
-- AND the authenticated cross-tenant published branches — a logged-in user
-- from another tenant must not bypass the publish token via the published
-- branch. Membership/ownership branches stay UNFILTERED so the resource's own
-- members keep reading token-gated resources in the console.
--
-- Idempotent.

-- ─── 1. Helper redefinitions (no implicit platform-role reach) ────────────────

-- Ownership + membership only. NULL-owner rows (system-owned) grant NOTHING
-- here — their visibility/management is handled by explicit policy arms
-- (platform surface per CI-7).
create or replace function public.can_access_owned_row(row_tenant_id uuid, row_owner_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when row_owner_user_id is null then false
    else public.can_administer_user_in_tenant(
      coalesce(row_tenant_id, public.default_tenant_for_user(row_owner_user_id)),
      row_owner_user_id
    )
  end
$$;

-- Insert path: own-row in an active membership's workspace. No content-admin
-- shortcut; system-owned inserts flow through explicit super-admin policy arms.
create or replace function public.can_insert_owned_row(target_tenant_id uuid, target_owner_user_id uuid default public.current_user_id())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select target_owner_user_id = public.current_user_id()
    and public.is_tenant_member(coalesce(target_tenant_id, public.current_tenant_id()))
$$;

-- Scope check: staff/root membership (with live support grant) or exact
-- claim-pair match. The is_content_admin() arm from 202612010004 is REMOVED.
create or replace function public.can_access_tenant_scope(p_tenant_id uuid, p_sub_tenant_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_claim_sub_tenant uuid;
begin
  if p_tenant_id is null then
    return false;
  end if;

  -- Staff tier: full workspace (root membership or tenant admin, live grants only).
  if public.is_tenant_root_member(p_tenant_id) then
    return true;
  end if;

  -- End-user tier: exact (tenant_id, sub_tenant_id) claim-pair match.
  v_claim_sub_tenant := public.current_sub_tenant_id();
  return coalesce((current_setting('request.jwt.claims', true))::jsonb ->> 'tenant_id', '') = p_tenant_id::text
     and v_claim_sub_tenant is not distinct from p_sub_tenant_id;
end;
$$;

-- ─── 2. api_token_required flags (columns needed by the RLS narrowing) ───────

alter table public.pages
  add column if not exists api_token_required boolean not null default false;
alter table public.objects
  add column if not exists api_token_required boolean not null default false;
alter table public.forms
  add column if not exists api_token_required boolean not null default false;

-- ─── 3. Webhook subscription policies (D12): strip super-admin arm ONLY ──────
-- Tenant-member path (CI-1: n8n automation accounts provision their own
-- workspace subscriptions) + support arm preserved verbatim (D10/CI-2).
-- Operator cross-tenant provisioning works via self-granted membership.

drop policy if exists webhook_subscriptions_select on public.webhook_subscriptions;
create policy webhook_subscriptions_select
  on public.webhook_subscriptions for select
  to authenticated
  using (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  );

drop policy if exists webhook_subscriptions_insert on public.webhook_subscriptions;
create policy webhook_subscriptions_insert
  on public.webhook_subscriptions for insert
  to authenticated
  with check (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  );

drop policy if exists webhook_subscriptions_update on public.webhook_subscriptions;
create policy webhook_subscriptions_update
  on public.webhook_subscriptions for update
  to authenticated
  using (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  )
  with check (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  );

drop policy if exists webhook_subscriptions_delete on public.webhook_subscriptions;
create policy webhook_subscriptions_delete
  on public.webhook_subscriptions for delete
  to authenticated
  using (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  );

drop policy if exists webhook_delivery_jobs_select on public.webhook_delivery_jobs;
create policy webhook_delivery_jobs_select
  on public.webhook_delivery_jobs for select
  to authenticated
  using (
    public.is_support()
    or public.is_tenant_member(tenant_id)
  );

-- ─── 4. Admin-tier authenticated selects: membership-scoped, published
--      branches preserved with the publish-token closure ──────────────────────

-- pages: cross-tenant published reads stay open for unflagged resources;
-- token-gated rows are reachable cross-tenant ONLY through the validated route
-- (own members keep access via the unfiltered can_access_owned_row branch).
drop policy if exists "authenticated_select_pages" on public.pages;
create policy "authenticated_select_pages"
  on public.pages
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or (status = 'published' and not api_token_required)
  );

-- forms: same shape as the historical published branch + closure.
drop policy if exists "authenticated_select_forms" on public.forms;
create policy "authenticated_select_forms"
  on public.forms
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or (
      status = 'published'
      and (share_enabled = true or api_enabled = true)
      and not api_token_required
    )
  );

-- llm_specs: global published+public specs stay readable by all authenticated
-- (CI-7 — agent and MCP flows depend on it); tenant-owned specs follow the
-- ordinary membership rules.
drop policy if exists "authenticated_select_llm_specs" on public.llm_specs;
create policy "authenticated_select_llm_specs"
  on public.llm_specs
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, created_by)
    or (status = 'published' and is_public = true)
  );

-- objects: anon published policy gains the closure. The authenticated select
-- policy stays staff-tier ONLY (202612010004) — end-users read via
-- get_object/list_objects_for_caller with read-path projection.
drop policy if exists "anon_select_objects" on public.objects;
create policy "anon_select_objects"
  on public.objects
  for select
  to anon
  using (
    (status)::text = 'published'::text
    and requires_auth = false
    and api_enabled = true
    and not api_token_required
  );

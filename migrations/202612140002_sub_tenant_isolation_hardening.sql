-- 202612140002_sub_tenant_isolation_hardening.sql
--
-- Sub-Workspace Lifecycle & Organization Onboarding (Chunk 1.6, Phase A) —
-- specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md §3.6.
--
-- Isolation audit result (corrects the plan's §3.6 assumption): pages, forms,
-- page_schemas, products and events evaluate membership through
-- can_access_owned_row() (ownership-based: own rows + tenant-admin arm), so a
-- sub-tenant-scoped member could NEVER read the whole workspace's content
-- there — the exact-pair objects RLS (D6) and entry grants are unchanged.
-- The REAL leaks are the select policies that use the bare, scope-blind
-- is_tenant_member(tenant_id) arm: any member — including a sub-tenant-scoped
-- Benutzer — could enumerate workspace-wide configuration/metadata rows.
--
-- Narrowed to root members (is_tenant_root_member = active root membership or
-- tenant admin, support-grant liveness included):
--   * object_role_policies          (202612010004) — role/policy names
--   * frontend_publish_tokens       (202612010008) — publish-token metadata
--   * tenant_registration_links     (202612080002) — link labels/roles
--   * tenant_role_definitions       (202612080001) — role names
--   * tenant_custom_field_definitions select + write (202610040003)
--
-- Published/anon branches, entry-grant arms and objects exact-pair RLS stay
-- byte-identical (K15/CI-24). tenant_users select is already self-or-admin
-- (202605240003) — no roster leak.
--
-- Idempotent: DROP POLICY IF EXISTS / CREATE POLICY.

-- ─── 1. object_role_policies ─────────────────────────────────────────────────

drop policy if exists "tenant_member_select_object_role_policies" on public.object_role_policies;
create policy "tenant_member_select_object_role_policies"
  on public.object_role_policies
  for select
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

-- ─── 2. frontend_publish_tokens ──────────────────────────────────────────────

drop policy if exists "tenant_admin_select_frontend_publish_tokens" on public.frontend_publish_tokens;
create policy "tenant_admin_select_frontend_publish_tokens"
  on public.frontend_publish_tokens
  for select
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

-- ─── 3. tenant_registration_links ────────────────────────────────────────────

drop policy if exists "tenant_member_select_tenant_registration_links" on public.tenant_registration_links;
create policy "tenant_member_select_tenant_registration_links"
  on public.tenant_registration_links
  for select
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

-- ─── 4. tenant_role_definitions ──────────────────────────────────────────────

drop policy if exists "tenant_member_select_tenant_role_definitions" on public.tenant_role_definitions;
create policy "tenant_member_select_tenant_role_definitions"
  on public.tenant_role_definitions
  for select
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

-- ─── 5. tenant_custom_field_definitions ──────────────────────────────────────

drop policy if exists tenant_custom_field_definitions_select on public.tenant_custom_field_definitions;
create policy tenant_custom_field_definitions_select
  on public.tenant_custom_field_definitions
  for select to authenticated
  using (public.is_content_admin() or public.is_tenant_root_member(tenant_id));

drop policy if exists tenant_custom_field_definitions_write on public.tenant_custom_field_definitions;
create policy tenant_custom_field_definitions_write
  on public.tenant_custom_field_definitions
  for all to authenticated
  using (public.is_content_admin() or public.is_tenant_root_member(tenant_id))
  with check (public.is_content_admin() or public.is_tenant_root_member(tenant_id));

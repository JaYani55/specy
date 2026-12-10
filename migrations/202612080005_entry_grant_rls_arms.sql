-- 202612080005_entry_grant_rls_arms.sql
--
-- Phase D slice 2: RLS grant arms for pages, page_schemas, forms (+ answers
-- read) and tenant-owned llm_specs (plan §5.2/§5.3).
--
-- Evaluation order stays additive (K15): existing model OR live grant.
--   select arm:  public.has_entry_grant('<type>', id, 'read')
--   update arm:  public.has_entry_grant('<type>', id, 'write')
-- Published/anon surfaces, api_token_required closures and membership
-- branches are preserved verbatim (CI-14); anonymous policy arms are NOT
-- touched; form submission endpoints are NEVER grant-gated (CI-15 —
-- forms_answers INSERT policies untouched); global/system llm_specs stay
-- outside the grant system (CI-7 — global specs are not tenant data).
--
-- Cross-tenant semantics: a grant to tenant B lets B's principals read/write
-- exactly that one entry — no membership side effects, no workspace-switcher
-- entries, hard-tenancy cutover untouched (CI-13).
--
-- Policy bodies re-issued verbatim from their current definitions
-- (202612070001 console published-scope fix, 202605240003 hardening,
-- 202606200001 page-schema visibility fix) with the grant arm appended.
-- Idempotent: DROP POLICY IF EXISTS / CREATE POLICY.

-- ─── 1. pages ────────────────────────────────────────────────────────────────

drop policy if exists "authenticated_select_pages" on public.pages;
create policy "authenticated_select_pages"
  on public.pages
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or (
      owner_user_id is null          -- system-owned platform surface
      and status = 'published'
      and not api_token_required
    )
    or public.has_entry_grant('page', id, 'read')
  );

drop policy if exists "staff_update_pages" on public.pages;
create policy "staff_update_pages"
  on public.pages
  for update
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('page', id, 'write')
  )
  with check (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('page', id, 'write')
  );

comment on policy "authenticated_select_pages" on public.pages is
  'Console scope: membership/ownership, system-owned published delivery, plus explicit per-entry read grants (Phase D).';

-- ─── 2. page_schemas ─────────────────────────────────────────────────────────

drop policy if exists "authenticated_select_page_schemas" on public.page_schemas;
create policy "authenticated_select_page_schemas"
  on public.page_schemas
  for select
  to authenticated
  using (
    owner_user_id is null
    or public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('page_schema', id, 'read')
  );

drop policy if exists "staff_update_page_schemas" on public.page_schemas;
create policy "staff_update_page_schemas"
  on public.page_schemas
  for update
  to authenticated
  using (
    (owner_user_id is null and public.is_super_admin())
    or public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('page_schema', id, 'write')
  )
  with check (
    (owner_user_id is null and public.is_super_admin())
    or public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('page_schema', id, 'write')
  );

-- ─── 3. forms (+ answers read arm; submissions stay ungated, CI-15) ─────────

drop policy if exists "authenticated_select_forms" on public.forms;
create policy "authenticated_select_forms"
  on public.forms
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or (
      owner_user_id is null          -- system-owned platform surface
      and status = 'published'
      and (share_enabled = true or api_enabled = true)
      and not api_token_required
    )
    or public.has_entry_grant('form', id, 'read')
  );

drop policy if exists "user_update_forms" on public.forms;
create policy "user_update_forms"
  on public.forms
  for update
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('form', id, 'write')
  )
  with check (
    public.can_access_owned_row(tenant_id, owner_user_id)
    or public.has_entry_grant('form', id, 'write')
  );

-- Results/answers READ arm: a form 'read' grant covers its answers.
-- Submission (INSERT) policies are deliberately untouched (CI-15).
drop policy if exists "user_select_forms_answers" on public.forms_answers;
create policy "user_select_forms_answers"
  on public.forms_answers
  for select
  to authenticated
  using (
    submitted_by = public.current_user_id()
    or exists (
      select 1
      from public.forms f
      where f.id = forms_answers.form_id
        and public.can_access_owned_row(f.tenant_id, f.owner_user_id)
    )
    or exists (
      select 1
      from public.forms f
      where f.id = forms_answers.form_id
        and public.has_entry_grant('form', f.id, 'read')
    )
  );

-- ─── 4. llm_specs (tenant-owned only; global/system specs untouched, CI-7) ──

drop policy if exists "authenticated_select_llm_specs" on public.llm_specs;
create policy "authenticated_select_llm_specs"
  on public.llm_specs
  for select
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, created_by)
    or (
      tenant_id is null              -- global/system specs (CI-7)
      and status = 'published'
      and is_public = true
    )
    or (
      tenant_id is not null
      and public.has_entry_grant('llm_spec', id, 'read')
    )
  );

drop policy if exists "authenticated_update_llm_specs" on public.llm_specs;
create policy "authenticated_update_llm_specs"
  on public.llm_specs
  for update
  to authenticated
  using (
    public.can_access_owned_row(tenant_id, created_by)
    or (
      tenant_id is not null
      and public.has_entry_grant('llm_spec', id, 'write')
    )
  )
  with check (
    public.can_access_owned_row(tenant_id, created_by)
    or (
      tenant_id is not null
      and public.has_entry_grant('llm_spec', id, 'write')
    )
  );

comment on policy "authenticated_select_llm_specs" on public.llm_specs is
  'Console scope: membership/ownership, global (tenant-unassigned) published+public specs for agent/MCP flows (CI-7), plus explicit per-entry read grants on tenant-owned specs (Phase D).';

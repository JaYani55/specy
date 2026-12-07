-- ─────────────────────────────────────────────────────────────────────────────
-- Console published-scope fix (owner decision 2026-12-07).
--
-- Problem: the hard-tenancy cutover (202612010007) carried a blanket
-- cross-tenant "published" arm into the AUTHENTICATED select policies of
-- pages / forms / llm_specs. Consequence: every authenticated user — including
-- fresh self-service `user` accounts — could read the published pages and
-- forms of ANY workspace through the console (PostgREST with a user JWT),
-- even though the same content was only ever meant for the PUBLIC (anon-key)
-- delivery surfaces: deployed frontends, share pages, the schema-scoped
-- published-pages REST API (admin-client based, unaffected by table RLS).
--
-- Intended design (matches the 202606200001 page_schemas lesson and the
-- pre-cutover conventions):
--   * Tenant-owned rows: visible to members only (can_access_owned_row).
--   * System-owned rows (owner_user_id IS NULL / tenant_id IS NULL for
--     llm_specs): platform surface — published/public rows stay readable by
--     all authenticated (CI-7: agent and MCP spec flows depend on global
--     specs). Without this arm, a logged-in user would see FEWER published
--     system rows than an anonymous visitor (anon policies are untouched).
--
-- Unchanged on purpose (legacy workflows, owner decision):
--   * ALL anon-key published policies (deployed frontends, share pages).
--   * The schema-scoped published-pages REST API and revalidation APIs —
--     they read via the admin client with explicit status filters, so the
--     table-RLS narrowing cannot alter their behavior.
--   * Object reads — RPC-level (get_object/list_objects_for_caller) with
--     their own published logic; the authenticated objects policy is already
--     staff-tier membership only (202612010004).
--   * Own members keep reading token-gated (api_token_required) resources of
--     their workspace via the unfiltered membership branch.
--
-- Idempotent.
-- ─────────────────────────────────────────────────────────────────────────────

-- ─── pages: tenant-owned published rows are members-only again ───────────────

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
  );

-- ─── forms: same narrowing (published cross-tenant arm removed) ───────────────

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
  );

-- ─── llm_specs: global (tenant-unassigned) published+public specs stay
--     readable by all authenticated (CI-7); tenant-owned specs become
--     members-only — the "tenant-owned specs follow the ordinary membership
--     rules" clause of the cutover comment is now actually enforced. ─────────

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
  );

comment on policy "authenticated_select_pages" on public.pages is
  'Console scope: membership/ownership only; published tenant content is delivered through the anon-key/public REST surfaces, never through a member-less user JWT.';
comment on policy "authenticated_select_forms" on public.forms is
  'Console scope: membership/ownership only; published share/api forms are delivered through the anon-key/public REST surfaces, never through a member-less user JWT.';
comment on policy "authenticated_select_llm_specs" on public.llm_specs is
  'Console scope: membership/ownership, plus global (tenant-unassigned) published+public specs for agent/MCP flows (CI-7).';

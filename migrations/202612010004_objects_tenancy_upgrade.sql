-- 202612010004_objects_tenancy_upgrade.sql
-- RBAC Rework Phase B (specs/plans/rbac-rework.md §4 Phase B item 4).
--
-- ALTER series on the EXISTING public.objects table (K4 — never a CREATE):
--   * sub_tenant_id (NULL stays root-scoped for all existing rows — backfill
--     is a no-op by definition),
--   * version bigint (optimistic locking) + realtime_enabled (companion plan),
--   * global unique(slug) → tenant-scope-unique lower(slug),
--   * object_role_policies (field-level RBAC),
--   * can_access_tenant_scope() / is_tenant_root_member() helpers,
--   * RLS rewrite: staff-tier CRUD; end-users get NO direct SELECT/UPDATE/
--     DELETE (they read via get_object/list_objects_for_caller and mutate via
--     patch_object — Phase B item 5); anon published policy unchanged.
--
-- Product/event projection compatibility (CI-10): sync_product_object_*_trigger
-- run as SECURITY DEFINER — function grants are untouched here and the version
-- trigger keeps firing on projection updates.
--
-- Idempotent.

-- ─── 1. Columns & indexes ────────────────────────────────────────────────────

alter table public.objects
  add column if not exists sub_tenant_id uuid null references public.sub_tenants(id) on delete cascade;

alter table public.objects
  add column if not exists version bigint not null default 1;

alter table public.objects
  add column if not exists realtime_enabled boolean not null default false;

create index if not exists idx_objects_tenant_sub_tenant
  on public.objects (tenant_id, sub_tenant_id) tablespace pg_default;

create index if not exists idx_objects_tenant_slug
  on public.objects (tenant_id, slug) tablespace pg_default;

-- ─── 2. Slug uniqueness: global → tenant-scope ───────────────────────────────
-- Old global constraint objects_slug_key (unique(slug)) is replaced by a
-- tenant-scope-unique expression index. Collisions across tenants/sub-tenants
-- are resolved by renaming all but the first occurrence with a `--v2` suffix
-- (renames are logged via RAISE WARNING for the migration log).

do $$
declare
  r record;
  v_new_slug text;
  v_suffix int;
begin
  -- Drop the global UNIQUE constraint (guard: only when still present).
  if exists (
    select 1 from pg_constraint
    where conname = 'objects_slug_key'
      and conrelid = 'public.objects'::regclass
      and contype = 'u'
  ) then
    alter table public.objects drop constraint objects_slug_key;
  end if;

  -- Resolve cross-scope slug collisions BEFORE creating the unique index:
  -- keep the first (oldest created_at, then smallest id) per scope, rename the rest.
  for r in
    select o.id, o.slug, o.tenant_id,
           row_number() over (
             partition by o.tenant_id,
                          coalesce(o.sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
                          lower(o.slug)
             order by o.created_at, o.id
           ) as rn
    from public.objects o
  loop
    if r.rn > 1 then
      v_suffix := 1;
      loop
        v_new_slug := r.slug || '--v' || v_suffix::text;
        exit when not exists (
          select 1 from public.objects o2
          where o2.tenant_id = r.tenant_id
            and coalesce(o2.sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)
                = coalesce((select sub_tenant_id from public.objects where id = r.id),
                           '00000000-0000-0000-0000-000000000000'::uuid)
            and lower(o2.slug) = lower(v_new_slug)
        );
        v_suffix := v_suffix + 1;
      end loop;
      update public.objects set slug = v_new_slug where id = r.id;
      raise warning 'objects slug collision: tenant % slug "%" renamed to "%" (id %)',
        r.tenant_id, r.slug, v_new_slug, r.id;
    end if;
  end loop;
end $$;

drop index if exists ux_objects_tenant_scope_slug;
create unique index if not exists ux_objects_tenant_scope_slug
  on public.objects (tenant_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(slug));

-- The markdown share_slug index (idx_objects_tenant_share_slug_unique) is
-- ALREADY tenant-scoped (202605310001) and remains unchanged.

-- ─── 3. Helpers ──────────────────────────────────────────────────────────────

-- Staff/root tier: active ROOT membership (sub_tenant_id IS NULL) or tenant
-- admin in the given workspace. End-users (concrete sub-tenant memberships)
-- are NOT staff-tier. is_tenant_admin() already implies a root membership.
create or replace function public.is_tenant_root_member(p_tenant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.tenant_users tu
    where tu.tenant_id = p_tenant_id
      and tu.user_id = public.current_user_id()
      and tu.status = 'active'
      and (
        tu.sub_tenant_id is null
        or tu.is_tenant_admin
      )
  )
$$;

-- Scope check per plan item 4: staff-level callers (root membership, tenant
-- admin, content admin until the Phase C cutover strips it) OR exact
-- claim-pair match for end-users.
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

  -- Staff tier: full workspace.
  if public.is_tenant_root_member(p_tenant_id) or public.is_content_admin() then
    return true;
  end if;

  -- End-user tier: exact (tenant_id, sub_tenant_id) claim-pair match.
  v_claim_sub_tenant := public.current_sub_tenant_id();
  return coalesce((current_setting('request.jwt.claims', true))::jsonb ->> 'tenant_id', '') = p_tenant_id::text
     and v_claim_sub_tenant is not distinct from p_sub_tenant_id;
end;
$$;

-- ─── 4. object_role_policies (field-level RBAC) ──────────────────────────────

create table if not exists public.object_role_policies (
  id uuid not null default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  sub_tenant_id uuid null references public.sub_tenants(id) on delete cascade,
  role_name text not null,
  read_paths text[] not null default '{}'::text[],
  write_paths text[] not null default '{}'::text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint object_role_policies_pkey primary key (id),
  constraint object_role_policies_role_check check (length(role_name) > 0),
  -- Check constraints must be subquery-free: reject NULL path entries via
  -- array_position. Embedded-NUL pointers are rejected at RUNTIME by the
  -- patch_object pointer helpers (chr(0) is not representable in a Postgres
  -- string literal, so a textual constraint cannot check for it).
  constraint object_role_policies_paths_check
    check (
      array_position(read_paths, null) is null
      and array_position(write_paths, null) is null
    )
) tablespace pg_default;

-- Scope-unique role names (root scope via the zero-uuid sentinel).
drop index if exists ux_object_role_policies_scope_role;
create unique index if not exists ux_object_role_policies_scope_role
  on public.object_role_policies
  (tenant_id, coalesce(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), role_name);

alter table public.object_role_policies enable row level security;

drop policy if exists "tenant_member_select_object_role_policies" on public.object_role_policies;
create policy "tenant_member_select_object_role_policies"
  on public.object_role_policies
  for select
  to authenticated
  using (public.is_tenant_member(tenant_id));

drop policy if exists "tenant_admin_insert_object_role_policies" on public.object_role_policies;
create policy "tenant_admin_insert_object_role_policies"
  on public.object_role_policies
  for insert
  to authenticated
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_update_object_role_policies" on public.object_role_policies;
create policy "tenant_admin_update_object_role_policies"
  on public.object_role_policies
  for update
  to authenticated
  using (public.is_tenant_admin(tenant_id))
  with check (public.is_tenant_admin(tenant_id));

drop policy if exists "tenant_admin_delete_object_role_policies" on public.object_role_policies;
create policy "tenant_admin_delete_object_role_policies"
  on public.object_role_policies
  for delete
  to authenticated
  using (public.is_tenant_admin(tenant_id));

drop trigger if exists set_object_role_policies_updated_at on public.object_role_policies;
create trigger set_object_role_policies_updated_at
  before update on public.object_role_policies
  for each row
  execute function set_current_timestamp_updated_at();

-- ─── 5. Version bump trigger ─────────────────────────────────────────────────
-- Keeps firing on projection updates (CI-10): the SECURITY DEFINER sync
-- functions UPDATE objects without touching version → the trigger bumps it.

create or replace function public.bump_objects_version()
returns trigger
language plpgsql
as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;

drop trigger if exists trg_objects_bump_version on public.objects;
create trigger trg_objects_bump_version
  before update on public.objects
  for each row
  execute function public.bump_objects_version();

-- ─── 6. RLS rewrite ──────────────────────────────────────────────────────────
-- Staff-tier CRUD via root-scope membership; end-users have NO direct row
-- access (reads happen through get_object/list_objects_for_caller, mutations
-- through patch_object — both SECURITY DEFINER with read-path projection).
-- The anon published policy is unchanged.

drop policy if exists "admin_select_objects" on public.objects;
drop policy if exists "admin_insert_objects" on public.objects;
drop policy if exists "admin_update_objects" on public.objects;
drop policy if exists "admin_delete_objects" on public.objects;

create policy "tenant_root_select_objects"
  on public.objects
  for select
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

create policy "tenant_root_insert_objects"
  on public.objects
  for insert
  to authenticated
  with check (public.is_tenant_root_member(tenant_id));

create policy "tenant_root_update_objects"
  on public.objects
  for update
  to authenticated
  using (public.is_tenant_root_member(tenant_id))
  with check (public.is_tenant_root_member(tenant_id));

create policy "tenant_root_delete_objects"
  on public.objects
  for delete
  to authenticated
  using (public.is_tenant_root_member(tenant_id));

-- anon published policy: unchanged from objects.sql (re-asserted idempotently
-- so the rewrite cannot silently drop the public read contract).
drop policy if exists "anon_select_objects" on public.objects;
create policy "anon_select_objects"
  on public.objects
  for select
  to anon
  using (
    (status)::text = 'published'::text
    and requires_auth = false
    and api_enabled = true
  );

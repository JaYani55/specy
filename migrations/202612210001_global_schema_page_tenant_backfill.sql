-- Backfill: pages under global default schemas must be tenant-stamped.
--
-- The seeded default page schemas ('blog', 'service-product', …) are global
-- resources (page_schemas.tenant_id is null, owner_user_id is null) visible to
-- every authenticated user (202606200001_page_schema_visibility_fix.sql).
-- Pages created under them via the API omit tenant_id and inherit the
-- pages.tenant_id column default (current_tenant_id), but console-created
-- pages historically forced tenant_id to null. Those orphan rows leak into
-- every account's schema listing (published pages pass the pages SELECT RLS
-- cross-tenant) while remaining uneditable for everyone but their owner.
--
-- Fix: stamp each orphan page with its owner's default workspace so the
-- "pages under global schemas carry their creator's workspace" invariant holds
-- universally. Idempotent: re-running updates nothing (tenant_id no longer
-- null). Rows without a resolvable owner (system pages) keep tenant_id null
-- and stay governed by the pages RLS ownership rules.

update public.pages p
set tenant_id = public.default_tenant_for_user(p.owner_user_id)
where p.tenant_id is null
  and p.owner_user_id is not null
  and public.default_tenant_for_user(p.owner_user_id) is not null
  and exists (
    select 1
    from public.page_schemas ps
    where ps.id = p.schema_id
      and ps.tenant_id is null
  );

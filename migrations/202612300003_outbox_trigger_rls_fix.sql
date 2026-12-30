-- 202612300003_outbox_trigger_rls_fix.sql
--
-- Fix RLS failures caused by trigger functions executing as the dashboard
-- caller. edge_sync_outbox intentionally has SELECT-only policies: direct
-- user INSERTs must not be enabled. Event producers must therefore run as
-- their owner, while the source row's own RLS remains authoritative.
--
-- ALTER FUNCTION preserves the latest deployed bodies, including the
-- project-aware old/new scope events and the polymorphic version fix.
-- Idempotent: ALTER FUNCTION / REVOKE / GRANT are safe to re-run.

-- ─── 1. Outbox event producers: owner executes the INSERT ──────────────────
ALTER FUNCTION public.edge_sync_entity_event() SECURITY DEFINER;
ALTER FUNCTION public.edge_sync_entity_event() SET search_path = public, pg_temp;

ALTER FUNCTION public.edge_sync_grant_event() SECURITY DEFINER;
ALTER FUNCTION public.edge_sync_grant_event() SET search_path = public, pg_temp;

ALTER FUNCTION public.edge_sync_schema_event() SECURITY DEFINER;
ALTER FUNCTION public.edge_sync_schema_event() SET search_path = public, pg_temp;

ALTER FUNCTION public.edge_sync_policy_event() SECURITY DEFINER;
ALTER FUNCTION public.edge_sync_policy_event() SET search_path = public, pg_temp;

ALTER FUNCTION public.edge_sync_sub_tenant_purge_event() SECURITY DEFINER;
ALTER FUNCTION public.edge_sync_sub_tenant_purge_event() SET search_path = public, pg_temp;

-- edge_sync_outbox_notify was already SECURITY DEFINER and is intentionally
-- unchanged. Product/event functions marked SECURITY INVOKER are also
-- intentionally unchanged: their caller-scoped RLS checks are the contract.

-- ─── 2. Keep the outbox read-only for dashboard roles ──────────────────────
-- Do not add an INSERT policy. Direct user writes are not part of the
-- contract; only event triggers and the service role may mutate the outbox.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.edge_sync_outbox FROM anon, authenticated;

-- ─── 3. Drain RPCs remain caller-scoped and service-role-only ──────────────
ALTER FUNCTION public.claim_edge_sync_outbox(p_limit integer) SECURITY INVOKER;
ALTER FUNCTION public.claim_edge_sync_outbox(p_limit integer) SET search_path = public, pg_temp;
ALTER FUNCTION public.mark_edge_sync_outbox_sent(p_ids bigint[]) SECURITY INVOKER;
ALTER FUNCTION public.mark_edge_sync_outbox_sent(p_ids bigint[]) SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.claim_edge_sync_outbox(p_limit integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_edge_sync_outbox_sent(p_ids bigint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_edge_sync_outbox(p_limit integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_edge_sync_outbox_sent(p_ids bigint[]) TO service_role;

-- ─── 4. Same RLS class in storage usage accounting ─────────────────────────
-- Direct object INSERT/DELETE is allowed for owners, but the allocation table
-- is admin-managed. The usage trigger must update the owner's counter as its
-- owner; tenant_id/user_id predicates in the existing body remain unchanged.
ALTER FUNCTION public.sync_tenant_storage_allocation_usage() SECURITY DEFINER;
ALTER FUNCTION public.sync_tenant_storage_allocation_usage() SET search_path = public, pg_temp;

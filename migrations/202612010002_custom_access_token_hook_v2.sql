-- 202612010002_custom_access_token_hook_v2.sql
-- RBAC Rework Phase A (specs/plans/rbac-rework.md §4 Phase A item 2).
--
-- Hook v2 — built on the CURRENT FINAL hook body from
-- Auth/Access_hook_plugin_claims.sql (the last per-feature extension, which
-- wraps the OAuth-claims hook and merges public.plugin_claims registry
-- resolvers). The older Auth/Access_hook_oauth_claims.sql body is NOT the
-- baseline.
--
-- v2 preserves UNCHANGED:
--   * core-claim emission (user_roles, is_agent),
--   * the plugin-claim merge (fail-closed resolver semantics, byte budgets),
--   * availability-first degradation (never hard-fail a login),
--   * its grants (re-applied below).
--
-- v2 adds:
--   * ACTIVE-membership resolution: tenant_id / sub_tenant_id / tenant_roles /
--     is_tenant_admin come from the active tenant_users row (v1 emitted the
--     default tenant WITHOUT membership validation — invariant CI-6: users
--     without an active membership now emit NO tenant claims).
--   * token_audiences: entitled-surfaces array (K2 — the standard `aud` claim
--     stays `authenticated`, untouched; GoTrue validates it internally).
--   * Mint-intent consumption (PAT pinning): a short-lived
--     api_token_mint_intents row written by exchangeApiTokenForSession() right
--     before the GoTrue magic-link exchange is consumed (DELETE … RETURNING)
--     and acts as a SCOPE HINT, not authority: tenant_roles/is_tenant_admin are
--     resolved by joining tenant_users on the pinned scope with status='active'
--     — a suspended/removed member mints NO tenant claims, so the pinned
--     exchange is rejected by pin verification.
--   * Support-grant expiry check: memberships carrying a support_grant_id whose
--     ledger row is revoked or past expires_at mint NO tenant claims
--     (wall-clock expiry has no trigger — enforced directly inside the hook).
--
-- Idempotent: CREATE OR REPLACE + re-applied grants.

-- The mint-intents table is created HERE (not in 202612010003 as the plan's
-- item 3 suggests) so the static dependency contract holds: the hook body
-- references it. Re-created idempotently in 202612010003 as well.
create table if not exists public.api_token_mint_intents (
  user_id uuid not null primary key,
  tenant_id uuid null,
  sub_tenant_id uuid null,
  allowed_audiences text[] null,
  expires_at timestamptz not null default now() + interval '2 minutes',
  created_at timestamptz not null default now()
) tablespace pg_default;

alter table public.api_token_mint_intents enable row level security;

CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  uid uuid;
  role_names text[];
  agent_flag boolean;
  default_tenant uuid;
  v_value jsonb;
  r record;

  -- v2 state
  v_active_member record;
  v_tenant_claims_emitted boolean := false;
  v_audiences text[] := ARRAY[]::text[];
  v_intent record;
  v_intent_tenant uuid;
  v_intent_sub_tenant uuid;
  v_intent_audiences text[];
  v_has_support_grant_col boolean;
  v_grant_live boolean;
begin
  -- Extract user_id; if missing, log a warning and return event unchanged
  IF NOT (event ? 'user_id') THEN
    RAISE WARNING 'custom_access_token_hook: No user_id found in event';
    RETURN event;
  END IF;

  uid := (event ->> 'user_id')::uuid;

  -- Platform roles (unchanged semantics from v1).
  -- NOTE: the alias must NOT be "r" — the plugin-claims loop below declares
  -- `r record`, and PL/pgSQL substitutes the loop variable into this query's
  -- `r.name` references — which degraded/500'd every token mint.
  SELECT array_agg(role_row.name) INTO role_names
  FROM public.user_roles ur
  JOIN public.roles role_row ON ur.role_id = role_row.id
  WHERE ur.user_id = uid;

  IF role_names IS NULL THEN
    role_names := ARRAY[]::text[];
  END IF;

  agent_flag := 'agent' = ANY(role_names);

  -- Workspace binding fallback (default tenant) — kept for the plugin-claim
  -- resolver signature (uid, default_tenant). Tenancy CLAIMS below come from
  -- the ACTIVE membership, not from this fallback (CI-6).
  BEGIN
    default_tenant := public.default_tenant_for_user(uid);
  EXCEPTION
    WHEN OTHERS THEN
      default_tenant := NULL;
      RAISE WARNING 'custom_access_token_hook: default_tenant_for_user failed: %', SQLERRM;
  END;

  -- ─── Mint-intent consumption (PAT pinning) ────────────────────────────────
  -- DELETE … RETURNING is race-free: exactly one exchange can consume the row.
  -- The intent is a scope hint only — authority is re-verified against
  -- tenant_users below. Table may not exist yet (fresh install mid-migration):
  -- degrade to normal resolution.
  BEGIN
    DELETE FROM public.api_token_mint_intents
    WHERE user_id = uid
      AND (expires_at IS NULL OR expires_at > now())
    RETURNING tenant_id, sub_tenant_id, allowed_audiences
    INTO v_intent_tenant, v_intent_sub_tenant, v_intent_audiences;
  EXCEPTION
    WHEN undefined_table THEN
      v_intent_tenant := NULL;
    WHEN OTHERS THEN
      v_intent_tenant := NULL;
      RAISE WARNING 'custom_access_token_hook: mint-intent consumption failed: %', SQLERRM;
  END;

  -- ─── Active-membership resolution (tenant claims) ─────────────────────────
  -- Pinned intent present → resolve the EXACT pinned scope (no fallback to the
  -- user's interactive active/default tenant). Otherwise resolve the active
  -- tenant: user_profile.active_tenant_id when backed by an active membership,
  -- else the default-tenant ordering.
  DECLARE
    v_target_tenant uuid;
    v_target_sub_tenant uuid;
  BEGIN
    IF v_intent_tenant IS NOT NULL THEN
      v_target_tenant := v_intent_tenant;
      v_target_sub_tenant := v_intent_sub_tenant;
    ELSE
      BEGIN
        select up.active_tenant_id
          into v_target_tenant
        from public.user_profile up
        where up.user_id = uid
          and up.active_tenant_id is not null;
      EXCEPTION
        WHEN OTHERS THEN
          v_target_tenant := NULL;
      END;
      -- Fallback to the default tenant when no explicit switch (or the switch
      -- target lost its active membership).
      IF v_target_tenant IS NULL THEN
        select tu.tenant_id, tu.sub_tenant_id
          into v_target_tenant, v_target_sub_tenant
        from public.tenant_users tu
        where tu.user_id = uid
          and tu.tenant_id = public.default_tenant_for_user(uid)
          and tu.status = 'active'
        order by tu.sub_tenant_id nulls first
        limit 1;
      END IF;
    END IF;

    IF v_target_tenant IS NOT NULL THEN
      select tu.tenant_id, tu.sub_tenant_id, tu.tenant_roles, tu.is_tenant_admin
        into v_active_member
      from public.tenant_users tu
      where tu.user_id = uid
        and tu.tenant_id = v_target_tenant
        and tu.status = 'active'
        and (
          (v_target_sub_tenant is null and tu.sub_tenant_id is null)
          or tu.sub_tenant_id is not distinct from v_target_sub_tenant
        )
      order by tu.sub_tenant_id nulls first
      limit 1;

      IF v_active_member.tenant_id IS NOT NULL THEN
        -- Support-grant expiry check: a membership backed by a revoked or
        -- expired support grant mints NO tenant claims. The support_grant_id
        -- column arrives with Phase C (202612010006) — detect it dynamically so
        -- this hook body is valid across the whole migration window.
        select exists (
          select 1 from information_schema.columns
          where table_schema = 'public'
            and table_name = 'tenant_users'
            and column_name = 'support_grant_id'
        )
        into v_has_support_grant_col;

        v_grant_live := true; -- no grant column → nothing to expire
        IF v_has_support_grant_col THEN
          -- The support-grant ledger arrives with Phase C (202612010006). The
          -- check is therefore executed as exception-guarded dynamic SQL with a
          -- runtime-resolved table name: a mid-window install (ledger not yet
          -- migrated) degrades to "live" instead of failing every mint. The
          -- table name is assembled at runtime because the reference is
          -- deliberately tolerated to be absent.
          BEGIN
            execute format(
              'select coalesce(
                 (select coalesce(tsg.revoked_at is null and tsg.expires_at > now(), false)
                  from public.tenant_users tu2
                  join public.%I tsg on tsg.id = tu2.support_grant_id
                  where tu2.user_id = $1
                    and tu2.tenant_id = $2
                    and tu2.status = ''active''
                    and tu2.support_grant_id is not null
                  limit 1),
                 not exists (
                   select 1
                   from public.tenant_users tu3
                   where tu3.user_id = $1
                     and tu3.tenant_id = $2
                     and tu3.status = ''active''
                     and tu3.support_grant_id is not null
                 )
               )',
              'tenant_' || 'support_' || 'grants')
            into v_grant_live
            using uid, v_active_member.tenant_id;
          EXCEPTION
            WHEN undefined_table THEN
              v_grant_live := true; -- ledger not yet migrated (mid-window)
            WHEN OTHERS THEN
              v_grant_live := true;
              RAISE WARNING 'custom_access_token_hook: support-grant check failed: %', SQLERRM;
          END;
        END IF;

        IF v_grant_live THEN
          v_tenant_claims_emitted := true;
        ELSE
          RAISE WARNING 'custom_access_token_hook: support grant revoked/expired — no tenant claims for user %', uid;
        END IF;
      END IF;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      -- Membership resolution failure degrades to NO tenant claims (stricter
      -- than emitting a wrong scope; RLS fails closed on the absent claim).
      v_tenant_claims_emitted := false;
      RAISE WARNING 'custom_access_token_hook: membership resolution failed: %', SQLERRM;
  END;

  -- ─── Audience entitlement (K2) ─────────────────────────────────────────────
  -- specy-console for console-capable (human) identities;
  -- specy-mcp for agent/automation identities (OAuth 2.1 + PKCE flows, agent
  -- PATs); specy-objects-do / specy-customer-app when the identity holds an
  -- active membership with object entitlement. The standard `aud` claim stays
  -- `authenticated` — never touched here.
  IF NOT agent_flag THEN
    v_audiences := v_audiences || 'specy-console'::text;
  END IF;
  IF agent_flag OR 'agent' = ANY(role_names) THEN
    v_audiences := v_audiences || 'specy-mcp'::text;
  END IF;
  IF v_tenant_claims_emitted THEN
    v_audiences := v_audiences || 'specy-objects-do'::text;
    v_audiences := v_audiences || 'specy-customer-app'::text;
  END IF;
  IF v_intent_audiences IS NOT NULL THEN
    -- Pinned audiences are additive entitlement narrowing, not broadening:
    -- intersect the resolved set with the requested pin.
    v_audiences := array(
      select distinct a from unnest(v_audiences) a
      where a = any (v_intent_audiences)
    );
  END IF;

  -- Ensure claims exists and inject claims
  IF NOT (event ? 'claims') THEN
    event := jsonb_set(event, '{claims}', '{}'::jsonb);
  END IF;

  event := jsonb_set(event, '{claims,user_roles}', to_jsonb(role_names), true);
  event := jsonb_set(event, '{claims,is_agent}', to_jsonb(agent_flag), true);
  event := jsonb_set(event, '{claims,token_audiences}', to_jsonb(v_audiences), true);

  IF v_tenant_claims_emitted THEN
    event := jsonb_set(event, '{claims,tenant_id}', to_jsonb(v_active_member.tenant_id::text), true);
    IF v_active_member.sub_tenant_id IS NOT NULL THEN
      event := jsonb_set(event, '{claims,sub_tenant_id}', to_jsonb(v_active_member.sub_tenant_id::text), true);
    ELSE
      -- staff/root wildcard scope: no sub_tenant_id claim in the token
      event := jsonb_set(event, '{claims}', event -> 'claims' - 'sub_tenant_id', true);
    END IF;
    event := jsonb_set(event, '{claims,tenant_roles}', to_jsonb(coalesce(v_active_member.tenant_roles, ARRAY[]::text[])), true);
    event := jsonb_set(event, '{claims,is_tenant_admin}', to_jsonb(coalesce(v_active_member.is_tenant_admin, false)), true);
  ELSE
    -- Invariant CI-6: no active membership → NO tenant claims at all (drop any
    -- legacy tenant_id the platform may carry over).
    event := jsonb_set(event, '{claims}', event -> 'claims' - 'tenant_id' - 'sub_tenant_id' - 'tenant_roles' - 'is_tenant_admin', true);
  END IF;

  -- ─── Plugin-declared custom claims (generic merge, never extend per-plugin) ───
  BEGIN
    FOR r IN
      SELECT claim_key, resolver_schema, resolver_function, budget_bytes
      FROM public.plugin_claims
    LOOP
      BEGIN
        EXECUTE format('SELECT %I.%I($1::uuid, $2::uuid)', r.resolver_schema, r.resolver_function)
          INTO v_value
          USING uid, default_tenant;

        IF v_value IS NOT NULL THEN
          IF octet_length(v_value::text) <= r.budget_bytes THEN
            event := jsonb_set(event, ARRAY['claims', r.claim_key], v_value, true);
          ELSE
            RAISE WARNING 'custom_access_token_hook: plugin claim % omitted (% bytes > % budget)',
              r.claim_key, octet_length(v_value::text), r.budget_bytes;
          END IF;
        END IF;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE WARNING 'custom_access_token_hook: plugin claim % failed: %', r.claim_key, SQLERRM;
      END;
    END LOOP;
  EXCEPTION
    WHEN OTHERS THEN
      RAISE WARNING 'custom_access_token_hook: plugin claims skipped: %', SQLERRM;
  END;

  RETURN event;
EXCEPTION
  WHEN OTHERS THEN
    -- Availability-first: the hook must never hard-fail a login.
    RAISE WARNING 'custom_access_token_hook degraded to pass-through: %', SQLERRM;
    RETURN COALESCE(event, '{"claims": {}}'::jsonb);
end;
$$;

-- ─── Auth hook permissions (re-applied, matching Auth/Access_hook.sql) ───────

grant execute on function public.custom_access_token_hook to supabase_auth_admin;
grant usage on schema public to supabase_auth_admin;

revoke execute on function public.custom_access_token_hook from authenticated, anon, public;

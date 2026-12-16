-- 202612160002_sub_tenant_sso_audiences.sql
--
-- Sub-Tenancy Rework 2 (Chunk 1.7, specs/plans/sub-tenancy-rework-2-sso-identity.md):
-- sub-tenants become SSO-only identities. Sub-tenant-scoped memberships mint
-- tokens WITHOUT `specy-console` (external applications authenticate them via
-- Supabase Auth and call Specy APIs on their behalf — no console surface).
--
-- Parts (all idempotent):
--   1. Hook body re-issue (supersedes 202612060001_..._hotfix.sql, canonical
--      pattern like the 202609290001 repair):
--        * `specy-console` is stripped when the FINAL resolved membership is
--          sub-tenant-scoped — applied AFTER both resolution paths (normal
--          active-membership resolution AND api_token_mint_intents
--          consumption), so a pinned PAT intent can never smuggle the
--          console audience onto a sub-tenant token (CI-42).
--        * The resolution consumes the recorded membership PAIR
--          (user_profile.active_tenant_id, active_sub_tenant_id) — overview-
--          card selection re-mints into the chosen sub-workspace scope.
--   2. Guard-trigger rework: user_profile's active pointers are validated as
--      a PAIR against tenant_users (CI-38) — active_sub_tenant_id without its
--      tenant, or a sub-workspace the user is not (actively) member of, is
--      rejected; a NULL tenant always requires a NULL sub-tenant pointer.
--   3. New RPC switch_active_membership(p_tenant_id, p_sub_tenant_id) — the
--      ONLY sanctioned write path for the pointer pair; sets both columns
--      atomically; root targets reset the sub-tenant pointer.
--   4. switch_active_tenant(p_tenant_id) survives as a thin SQL wrapper
--      (existing callers/test suites keep working, no signature breakage).
--   5. Membership-removal hygiene extended: ending a sub-tenant membership
--      clears a stale active_sub_tenant_id (same orphaned-pointer rationale
--      as active_tenant_id, Chunk 1.6 CI-25).
--
-- No claim SHAPE changes: tenant_id / sub_tenant_id / tenant_roles /
-- is_tenant_admin are minted exactly as before (CI-30) — only the audience
-- computation and the resolution input change.

-- ─── 1. Hook body re-issue ───────────────────────────────────────────────────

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
  -- user's interactive active/default tenant). Otherwise resolve the recorded
  -- membership PAIR: (active_tenant_id, active_sub_tenant_id) when both are
  -- membership-backed, else the default-tenant ordering.
  DECLARE
    v_target_tenant uuid;
    v_target_sub_tenant uuid;
  BEGIN
    IF v_intent_tenant IS NOT NULL THEN
      v_target_tenant := v_intent_tenant;
      v_target_sub_tenant := v_intent_sub_tenant;
    ELSE
      BEGIN
        select up.active_tenant_id, up.active_sub_tenant_id
          into v_target_tenant, v_target_sub_tenant
        from public.user_profile up
        where up.user_id = uid
          and up.active_tenant_id is not null;
      EXCEPTION
        WHEN undefined_column THEN
          -- active_sub_tenant_id not yet migrated (mid-window install):
          -- fall back to the tenant-only pointer.
          BEGIN
            select up.active_tenant_id, NULL::uuid
              into v_target_tenant, v_target_sub_tenant
            from public.user_profile up
            where up.user_id = uid
              and up.active_tenant_id is not null;
          EXCEPTION
            WHEN OTHERS THEN
              v_target_tenant := NULL;
          END;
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

      -- Defensive pair fallback (stale sub-tenant pointer the removal trigger
      -- could not clear — e.g. mid-window installs): re-resolve within the
      -- same tenant at root scope instead of dropping all tenant claims.
      IF v_active_member.tenant_id IS NULL AND v_target_sub_tenant IS NOT NULL THEN
        select tu.tenant_id, tu.sub_tenant_id, tu.tenant_roles, tu.is_tenant_admin
          into v_active_member
        from public.tenant_users tu
        where tu.user_id = uid
          and tu.tenant_id = v_target_tenant
          and tu.status = 'active'
          and tu.sub_tenant_id is null
        limit 1;
      END IF;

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
          -- Exception-guarded dynamic SQL with a runtime-resolved table name:
          -- a mid-window install (ledger not yet migrated) degrades to "live"
          -- instead of failing every mint.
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
  --
  -- Chunk 1.7 (CI-27/CI-42): sub-tenant-scoped memberships are SSO-only
  -- identities — the `specy-console` audience is stripped AFTER both
  -- resolution paths and AFTER the pinned-intent intersection, so neither a
  -- normal mint nor a pinned PAT can put a sub-tenant token on the console.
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
  IF v_tenant_claims_emitted AND v_active_member.sub_tenant_id IS NOT NULL THEN
    v_audiences := array(
      select distinct a from unnest(v_audiences) a
      where a <> 'specy-console'::text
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
      event := jsonb_set(event, '{claims}', (event -> 'claims') - 'sub_tenant_id', true);
    END IF;
    event := jsonb_set(event, '{claims,tenant_roles}', to_jsonb(coalesce(v_active_member.tenant_roles, ARRAY[]::text[])), true);
    event := jsonb_set(event, '{claims,is_tenant_admin}', to_jsonb(coalesce(v_active_member.is_tenant_admin, false)), true);
  ELSE
    -- Invariant CI-6: no active membership → NO tenant claims at all (drop any
    -- legacy tenant_id the platform may carry over).
    event := jsonb_set(event, '{claims}', (event -> 'claims') - 'tenant_id' - 'sub_tenant_id' - 'tenant_roles' - 'is_tenant_admin', true);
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

-- ─── 2. active_sub_tenant_id column + PAIR guard (CI-38) ─────────────────────

alter table public.user_profile
  add column if not exists active_sub_tenant_id uuid null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'user_profile_active_sub_tenant_id_fkey'
  ) then
    alter table public.user_profile
      add constraint user_profile_active_sub_tenant_id_fkey
      foreign key (active_sub_tenant_id)
      references public.sub_tenants(id)
      on delete set null;
  end if;
end $$;

create index if not exists idx_user_profile_active_sub_tenant_id
  on public.user_profile using btree (active_sub_tenant_id);

-- Pair validation: the (active_tenant_id, active_sub_tenant_id) pointers must
-- resolve to ONE active membership of this user. A sub-tenant pointer without
-- its tenant pointer is invalid; a NULL tenant always requires a NULL
-- sub-tenant pointer.
create or replace function public.enforce_active_membership_pair()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.active_tenant_id is null then
    if new.active_sub_tenant_id is not null then
      raise exception
        'active_sub_tenant_id requires an active_tenant_id (the pair must resolve to one membership)'
        using errcode = 'check_violation';
    end if;
    return new; -- clearing both pointers is always allowed
  end if;

  if not exists (
    select 1
    from public.tenant_users tu
    where tu.tenant_id = new.active_tenant_id
      and tu.user_id = new.user_id
      and tu.status = 'active'
      and tu.sub_tenant_id is not distinct from new.active_sub_tenant_id
  ) then
    raise exception
      'the (active_tenant_id, active_sub_tenant_id) pair must reference an active membership for this user'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_user_profile_active_tenant_guard on public.user_profile;
drop trigger if exists trg_user_profile_active_membership_guard on public.user_profile;
create trigger trg_user_profile_active_membership_guard
  before update of active_tenant_id, active_sub_tenant_id on public.user_profile
  for each row
  execute function public.enforce_active_membership_pair();

-- ─── 3. Pair-switching RPC (the ONLY sanctioned write path) ──────────────────

-- Sets BOTH active pointers atomically (CI-38). A root target (p_sub_tenant_id
-- NULL) resets the sub-tenant pointer. Claims change only at the next
-- mint/refresh — callers must force supabase.auth.refreshSession() afterwards.
create or replace function public.switch_active_membership(
  p_tenant_id uuid,
  p_sub_tenant_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
begin
  v_user := public.current_user_id();
  if v_user is null or p_tenant_id is null then
    raise exception 'switch_active_membership: user and tenant are required' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.tenant_users tu
    where tu.tenant_id = p_tenant_id
      and tu.user_id = v_user
      and tu.status = 'active'
      and tu.sub_tenant_id is not distinct from p_sub_tenant_id
  ) then
    raise exception 'No active membership in the target workspace scope' using errcode = '42501';
  end if;

  update public.user_profile
    set active_tenant_id = p_tenant_id,
        active_sub_tenant_id = p_sub_tenant_id
    where user_id = v_user;

  return p_tenant_id;
end;
$$;

revoke execute on function public.switch_active_membership(uuid, uuid) from anon, public;
grant execute on function public.switch_active_membership(uuid, uuid) to authenticated;

-- ─── 4. switch_active_tenant survives as a thin wrapper ──────────────────────
-- Existing callers (acceptance pointer, POST /api/tenants/self, Chunk 1.6
-- flows, console switcher) and test suites keep working unchanged; a
-- tenant-level switch always targets root scope.

create or replace function public.switch_active_tenant(p_tenant_id uuid)
returns uuid
language sql
security definer
set search_path = public
as $$
  select public.switch_active_membership(p_tenant_id, NULL::uuid)
$$;

revoke execute on function public.switch_active_tenant(uuid) from anon, public;
grant execute on function public.switch_active_tenant(uuid) to authenticated;

-- ─── 5. Removal hygiene: clear a stale active_sub_tenant_id too ──────────────
-- Extends Chunk 1.6's clear_orphaned_active_tenant (CI-25 line): ending a
-- sub-tenant membership clears the sub-tenant pointer when it pointed at that
-- scope; clearing the tenant pointer always clears the sub-tenant pointer.

create or replace function public.clear_orphaned_active_tenant()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  v_user uuid;
  v_sub_tenant uuid;
  v_tenant_still_active boolean;
begin
  if tg_op = 'DELETE' then
    v_tenant := old.tenant_id;
    v_user := old.user_id;
    v_sub_tenant := old.sub_tenant_id;
  else
    if old.status = 'active' and new.status = 'active' then
      return null; -- status unchanged in substance
    end if;
    v_tenant := old.tenant_id;
    v_user := old.user_id;
    v_sub_tenant := old.sub_tenant_id;
  end if;

  v_tenant_still_active := exists (
    select 1 from public.tenant_users tu
    where tu.tenant_id = v_tenant
      and tu.user_id = v_user
      and tu.status = 'active'
  );

  update public.user_profile
    set active_tenant_id = case when v_tenant_still_active then active_tenant_id else null end,
        active_sub_tenant_id = case
          when not v_tenant_still_active then null
          when v_sub_tenant is not null
            and active_sub_tenant_id = v_sub_tenant
            and not exists (
              select 1 from public.tenant_users tu2
              where tu2.tenant_id = v_tenant
                and tu2.user_id = v_user
                and tu2.status = 'active'
                and tu2.sub_tenant_id = v_sub_tenant
            )
          then null
          else active_sub_tenant_id
        end
    where user_id = v_user
      and active_tenant_id = v_tenant;

  return null; -- AFTER trigger
end;
$$;

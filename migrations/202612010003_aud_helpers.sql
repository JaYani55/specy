-- 202612010003_aud_helpers.sql
-- RBAC Rework Phase A (specs/plans/rbac-rework.md §4 Phase A item 3).
--
--   * public.token_audiences() / public.has_audience(text) — read the
--     top-level `token_audiences` claim (K2). RLS stays identity-scoped (not
--     surface-scoped); these serve the API-route guards (requireAudience()).
--   * public.api_token_mint_intents — short-lived PAT-pinning scope hints
--     written by exchangeApiTokenForSession() immediately before the GoTrue
--     magic-link exchange and consumed (DELETE … RETURNING) by hook v2.
--     Service-key only (no RLS policies = inaccessible to anon/authenticated).
--   * api_tokens gains the pin columns: pinned_tenant_id, pinned_sub_tenant_id,
--     allowed_aud text[] (Phase A backend item "PAT pinning").
--
-- Idempotent.

-- ─── 1. Audience helpers ─────────────────────────────────────────────────────

create or replace function public.token_audiences()
returns text[]
language sql
stable
as $$
  select coalesce(
    array(
      select jsonb_array_elements_text(
        (current_setting('request.jwt.claims', true))::jsonb -> 'token_audiences'
      )
    ),
    ARRAY[]::text[]
  )
$$;

create or replace function public.has_audience(target_aud text)
returns boolean
language sql
stable
as $$
  select target_aud = any (public.token_audiences())
$$;

-- ─── 2. Mint intents (PAT pinning) ──────────────────────────────────────────

create table if not exists public.api_token_mint_intents (
  user_id uuid not null primary key,
  tenant_id uuid null,
  sub_tenant_id uuid null,
  allowed_audiences text[] null,
  expires_at timestamptz not null default now() + interval '2 minutes',
  created_at timestamptz not null default now()
) tablespace pg_default;

create index if not exists idx_api_token_mint_intents_expiry
  on public.api_token_mint_intents (expires_at) tablespace pg_default;

comment on table public.api_token_mint_intents is
  'Short-lived PAT-pinning scope hints. Written by the Worker immediately before the GoTrue magic-link exchange; consumed (DELETE .. RETURNING) by custom_access_token_hook v2. Scope HINT only — authority is re-verified against tenant_users at mint time. Service-key only.';

-- No RLS policies: the table is enabled but has zero policies, so only the
-- service key (and SECURITY DEFINER hook) can touch it.
alter table public.api_token_mint_intents enable row level security;

-- Sweeping: expired intents are inert by expiry check at consumption, but a
-- periodic sweep keeps the table small (best-effort, no cron dependency).
create or replace function public.sweep_api_token_mint_intents()
returns void
language sql
as $$
  delete from public.api_token_mint_intents where expires_at <= now() - interval '1 hour';
$$;

-- ─── 3. api_tokens pin columns ───────────────────────────────────────────────

alter table public.api_tokens
  add column if not exists pinned_tenant_id uuid null references public.tenants(id) on delete set null;

alter table public.api_tokens
  add column if not exists pinned_sub_tenant_id uuid null references public.sub_tenants(id) on delete set null;

alter table public.api_tokens
  add column if not exists allowed_aud text[] null;

comment on column public.api_tokens.pinned_tenant_id is
  'Optional scope pin: exchanges mint tenant claims for this scope only (hint re-verified against tenant_users at mint time).';
comment on column public.api_tokens.allowed_aud is
  'Optional audience pin (token_audiences narrowing). Mandatory for super-admin PATs.';

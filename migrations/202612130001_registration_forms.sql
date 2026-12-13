-- 202612130001_registration_forms.sql
--
-- Registration forms (plan: specs/plans/registration-forms-and-confirmation-mails.md).
--
-- Every tenant registration link gains an auto-generated forms entry
-- (`public.forms.type = 'registration'`, new enum value) that carries the
-- locked system blocks (e-mail / username / password) plus admin-added custom
-- fields. The link references its form via `registration_form_id`; acceptance
-- stores the submitted custom fields as a `forms_answers` row with the new
-- `submitted_via = 'registration'` channel.
--
-- Idempotent: guarded existence checks; safe to run multiple times.
-- Forward-only core migration (K6) — registered in MIGRATION_ORDER_CORE.

-- ── 1. New form type ─────────────────────────────────────────────────────────
-- Own statement: ALTER TYPE ... ADD VALUE cannot run in the same transaction
-- as statements that use the new value, and idempotency is provided by the
-- IF NOT EXISTS guard. The schema guard below only *defines* a trigger here —
-- it executes on later writes, so the new enum value is safe to reference.
ALTER TYPE public.form_type ADD VALUE IF NOT EXISTS 'registration';

-- ── 2. Link → form reference ─────────────────────────────────────────────────
-- One registration form per link; links created before this migration keep
-- NULL and behave byte-identically (CI-27). ON DELETE SET NULL: deleting a
-- form never cascades into links (the link row is the lifecycle owner).
alter table public.tenant_registration_links
  add column if not exists registration_form_id uuid null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'tenant_registration_links_registration_form_id_fkey'
  ) then
    alter table public.tenant_registration_links
      add constraint tenant_registration_links_registration_form_id_fkey
      foreign key (registration_form_id) references public.forms (id)
      on delete set null;
  end if;
end
$$;

create index if not exists idx_tenant_registration_links_registration_form
  on public.tenant_registration_links using btree (registration_form_id)
  where registration_form_id is not null;

-- ── 3. Registration schema guard (CI-31) ─────────────────────────────────────
-- The locked system blocks are immutable across every write path (Form Editor
-- via PostgREST, API, admin client): names, types and required flags cannot be
-- removed or weakened, and an existing registration form cannot be converted
-- to another type (that would orphan its link).
create or replace function public.registration_form_schema_is_valid(p_schema jsonb)
returns boolean
language plpgsql
immutable
as $$
begin
  return coalesce(
    (
      p_schema->'registration_email'->>'type' = 'email'
      and p_schema->'registration_email'->>'required' = 'true'
      and p_schema->'registration_username'->>'type' = 'text'
      and p_schema->'registration_username'->>'required' = 'true'
      and p_schema->'registration_password'->>'type' = 'text'
      and p_schema->'registration_password'->>'required' = 'true'
    ),
    false
  );
end;
$$;

create or replace function public.guard_registration_form_schema()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.type::text <> 'registration' then
    if tg_op = 'UPDATE' and old.type::text = 'registration' then
      raise exception 'registration_form_type_locked: a registration form cannot be converted to another type'
        using errcode = '23514';
    end if;
    return new;
  end if;

  -- Present + required for all three system blocks …
  if not (registration_form_schema_is_valid(coalesce(new.schema, '{}'::jsonb))) then
    raise exception 'registration_form_system_fields_invalid: the locked system blocks (registration_email, registration_username, registration_password) must stay present, required and of their fixed type'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists guard_registration_form_schema_trigger on public.forms;
create trigger guard_registration_form_schema_trigger
  before insert or update on public.forms
  for each row
  execute function public.guard_registration_form_schema();

-- ── 4. New answers channel ───────────────────────────────────────────────────
-- Registration acceptance stores the custom-field answers as a forms_answers
-- row; the channel value marks them in the review UI and metadata blocks.
alter table public.forms_answers
  drop constraint if exists forms_answers_submitted_via_check;

alter table public.forms_answers
  add constraint forms_answers_submitted_via_check check (
    (submitted_via)::text = any (
      array['share'::text, 'api'::text, 'page'::text, 'registration'::text]
    )
  );

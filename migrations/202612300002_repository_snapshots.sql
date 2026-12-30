-- Private, project-scoped repository snapshots. R2 objects are deleted by the
-- Worker before metadata rows during expiry purges; no browser table policies.
create table if not exists public.project_repository_snapshots (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  created_by uuid null,
  idempotency_key uuid not null,
  storage_key text not null unique,
  protocol_version integer not null default 1 check (protocol_version = 1),
  include jsonb not null default '["design", "schemas", "frontend"]'::jsonb,
  include_collections boolean not null default false,
  include_objects boolean not null default false,
  manifest jsonb not null,
  file_count integer not null default 0 check (file_count >= 0),
  total_bytes bigint not null default 0 check (total_bytes >= 0),
  compressed_bytes bigint not null default 0 check (compressed_bytes >= 0),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  constraint project_repository_snapshots_idempotency unique (project_id, idempotency_key),
  constraint project_repository_snapshots_expiry check (expires_at > created_at)
);

create index if not exists idx_project_repository_snapshots_expiry
  on public.project_repository_snapshots (expires_at);
create index if not exists idx_project_repository_snapshots_project_created
  on public.project_repository_snapshots (project_id, created_at desc);

alter table public.project_repository_snapshots enable row level security;
revoke all on table public.project_repository_snapshots from anon, authenticated;

comment on table public.project_repository_snapshots is
  'Private 24-hour repository archives; service-role metadata only, R2 content purged by the Worker before row deletion.';

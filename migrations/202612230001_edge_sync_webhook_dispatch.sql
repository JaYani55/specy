-- ═══════════════════════════════════════════════════════════════════════════
-- 202612230001_edge_sync_webhook_dispatch.sql
--
-- Write-time webhook dispatch for the edge-sync outbox (plan §8.2, W-1…W-7).
--
-- Why: the Phase 3 drain ran on a minute-cron and executed the claim scan
-- every minute even when the outbox was empty (1440×/day, idle or not) —
-- violating "no actions means no read and no write". The outbox triggers
-- already capture every change AT WRITE TIME; this migration makes the
-- DISPATCH write-time too: each outbox INSERT fires a pg_net webhook to the
-- core Worker endpoint POST /api/edge-sync/flush, which claims pending rows
-- (FOR UPDATE SKIP LOCKED — unchanged) and enqueues them onto the queue.
--
-- Debounce (burst coalescing): the trigger fires only when the inserted row
-- is the ONLY pending row — a write burst produces one flush per burst. A
-- concurrent double-fire is harmless (the flush route is idempotent).
--
-- Durability without a cron: pg_net is fire-and-forget. A failed flush leaves
-- the row unclaimed; the NEXT write flushes all pending rows (self-healing),
-- and the daily reconcile sweep is the backstop (ED-9). No cron needed for
-- drain correctness. Operators without pg_net set
-- system_config ('edge_sync', 'webhook_mode') = 'cron' and re-enable the
-- minute cron — the flush route stays harmless in that mode.
--
-- Secret threat model: the flush endpoint can only trigger a drain of rows
-- ALREADY persisted in Postgres — it reads no content and its worst-case
-- abuse is a harmless no-op drain. The bearer secret lives in system_config
-- (SQL-readable by the trigger function, under the same low-sensitivity
-- class as the mail/webhook edge-function keys). Rotation: system_config
-- upsert; the next trigger fire picks it up.
--
-- Idempotent: CREATE OR REPLACE / DROP TRIGGER IF EXISTS / ON CONFLICT seeds.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. pg_net (guarded — self-hosted installs without it keep working:
--        the trigger then fires nothing and the cron fallback applies) ────
do $$
begin
  if to_regnamespace('net') is null then
    begin
      create extension if not exists pg_net;
    exception when others then
      raise notice 'pg_net not available (%) — edge-sync webhook dispatch disabled; set webhook_mode = ''cron''.', SQLERRM;
    end;
  end if;
end $$;

-- ── 2. system_config seeds (namespace `edge_sync`) ──────────────────────────
-- webhook_url   — full flush endpoint URL, e.g. https://<worker>/api/edge-sync/flush
--                 (filled by the setup wizard after the first deploy; empty =
--                 dispatch disabled, the scheduled reconcile backstop remains)
-- webhook_secret — bearer secret for the flush endpoint (wizard-generated,
--                 32-byte hex; rotation = upsert of this row)
-- webhook_mode   — 'webhook' (default, write-time) | 'cron' (fallback: drain
--                 via a scheduled cron again; the notify trigger stands down)

insert into public.system_config (namespace, key, value)
values
  ('edge_sync', 'webhook_url', ''),
  ('edge_sync', 'webhook_secret', ''),
  ('edge_sync', 'webhook_mode', 'webhook')
on conflict (namespace, key) do nothing;

-- ── 3. Notify trigger function (fires per outbox INSERT, debounced) ─────────
create or replace function public.edge_sync_outbox_notify()
returns trigger
language plpgsql
security definer
set search_path = public, net, pg_catalog
as $$
declare
  v_pending integer;
  v_mode text;
  v_url text;
  v_secret text;
begin
  -- Configurable dispatch mode: 'cron' stands the webhook down entirely.
  select value into v_mode from public.system_config
    where namespace = 'edge_sync' and key = 'webhook_mode';
  if coalesce(v_mode, 'webhook') <> 'webhook' then
    return null;
  end if;

  select value into v_url from public.system_config
    where namespace = 'edge_sync' and key = 'webhook_url';
  select value into v_secret from public.system_config
    where namespace = 'edge_sync' and key = 'webhook_secret';
  if v_url is null or btrim(v_url) = '' or v_secret is null or btrim(v_secret) = '' then
    -- Not configured (e.g. fresh install before first deploy): stay silent.
    -- Pending rows self-heal on the next write's flush or via reconcile.
    return null;
  end if;

  -- Burst coalescing: only the first pending row of a burst fires the flush.
  select count(*) into v_pending
    from public.edge_sync_outbox where sent_at is null;
  if v_pending > 1 then
    return null;
  end if;

  if to_regnamespace('net') is not null then
    begin
      perform net.http_post(
        url := btrim(v_url),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || btrim(v_secret)
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 5000
      );
    exception when others then
      -- pg_net request submission failed — the row stays unclaimed and the
      -- next write (or the reconcile backstop) drains it. Never block writes.
      raise notice 'edge_sync_outbox_notify: http_post failed (%).', SQLERRM;
    end;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_edge_sync_outbox_notify on public.edge_sync_outbox;
create trigger trg_edge_sync_outbox_notify
  after insert on public.edge_sync_outbox
  for each row execute function public.edge_sync_outbox_notify();

-- ── 4. Page-schema change events (native Edge-DB mirror, plan §8.3 W-9) ─────
-- The Edge-DB mirrors page_schemas natively (0003_specy_core_content.sql);
-- schema edits must propagate like entity edits — via the same outbox.
-- Tenant-less (global/system) schemas cannot target a tenant's Edge-DB and
-- are skipped (they reach tenant Edge-DBs only via the reconcile, which
-- resolves each page's referenced schema).
create or replace function public.edge_sync_schema_event()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_row record;
begin
  v_row := case when TG_OP = 'DELETE' then OLD else NEW end;
  if v_row.tenant_id is null then
    return null;
  end if;
  insert into public.edge_sync_outbox (message)
  values (jsonb_build_object(
    'type', 'edge.sync.schema',
    'tenantId', v_row.tenant_id::text,
    'schemaId', v_row.id::text
  ));
  return null;
end;
$$;

drop trigger if exists trg_edge_sync_schemas on public.page_schemas;
create trigger trg_edge_sync_schemas
  after insert or update or delete on public.page_schemas
  for each row execute function public.edge_sync_schema_event();

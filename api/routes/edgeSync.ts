import { Hono } from 'hono';
import { createSupabaseAdminClient, type Env } from '../lib/supabase';
import { drainEdgeSyncOutbox, flushSecretMatches } from '../lib/queueEvents';

/**
 * Edge-sync outbox flush — write-time webhook dispatch (plan §8.2, W-2).
 *
 * Called by the Postgres notify trigger (`edge_sync_outbox_notify`,
 * migration 202612230001) via pg_net the instant an outbox row is inserted.
 * The endpoint claims pending outbox rows (FOR UPDATE SKIP LOCKED) and
 * enqueues them onto the core edge-sync queue — replacing the former
 * minute-cron drain, so an idle outbox produces ZERO database reads/writes.
 *
 * Auth: bearer secret from `public.system_config ('edge_sync',
 * 'webhook_secret')`. The secret is a low-sensitivity dispatch secret — the
 * endpoint can only trigger a drain of rows ALREADY persisted in Postgres,
 * reads no content, and a leaked value enables nothing but a harmless
 * idempotent no-op drain (bounded by the claim limit).
 *
 * This route intentionally does NOT use the auth middleware — it is a
 * service-to-service webhook, not a dashboard surface.
 */

const edgeSync = new Hono<{ Bindings: Env }>();

edgeSync.post('/flush', async (c) => {
  const presented = (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!presented) {
    return c.json({ error: 'Missing bearer secret' }, 401);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('system_config')
    .select('value')
    .eq('namespace', 'edge_sync')
    .eq('key', 'webhook_secret')
    .maybeSingle<{ value: string }>();

  if (error) {
    console.error('[edge-sync] flush secret lookup failed:', error);
    return c.json({ error: 'Flush secret unavailable' }, 503);
  }

  const expected = data?.value?.trim() ?? '';
  if (expected === '' || !flushSecretMatches(presented, expected)) {
    return c.json({ error: 'Invalid bearer secret' }, 401);
  }

  const enqueued = await drainEdgeSyncOutbox(c.env, admin);
  return c.json({ ok: true, enqueued });
});

export default edgeSync;

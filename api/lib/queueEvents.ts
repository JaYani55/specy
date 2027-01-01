/**
 * Core queue-event surface — generic entity-change emission.
 *
 * Plan: specs/plans/managed-edge-dbs-content-sync.md §3.4 (Phase 3).
 *
 * EUPL boundary: Core owns the queue binding (EDGE_SYNC_QUEUE) and emits
 * OPAQUE messages. Core has zero knowledge of what `edge.sync.*` means
 * beyond the envelope — consumers are plugins via the registered
 * `queue.message` hook (fan-out in api/index.ts `queue()`).
 *
 * Emission paths:
 *   * Postgres writes that bypass the API (SPA→PostgREST pages writes,
 *     patch_object RPC, delete_sub_tenant RPC, object_role_policies CRUD)
 *     land in `public.edge_sync_outbox` via triggers; the write-time webhook
 *     (pg_net notify trigger → POST /api/edge-sync/flush) claims rows with
 *     FOR UPDATE SKIP LOCKED and enqueues them (never double-enqueue, never
 *     lose an edit — invariant ED-9). Idle outbox = zero DB reads/writes
 *     (plan §8 W-6/W-14: no drain cron).
 *   * Anything else (plugin actions, manual reconcile) uses
 *     `enqueueCoreQueueMessage` directly.
 */

import type { Env } from './supabase';

/**
 * Constant-time comparison of the flush bearer secret (W-3). Never leaks
 * timing information about the expected secret's prefix on mismatch.
 */
export function flushSecretMatches(presented: string, expected: string): boolean {
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

// ─── Message envelope (opaque to Core) ──────────────────────────────────────

export type EdgeSyncEntityType = 'page' | 'object';

export type EdgeSyncMessage =
  | { type: 'edge.sync.entity'; tenantId: string; projectId?: string | null; entityType: EdgeSyncEntityType; entityId: string; version: number }
  | { type: 'edge.sync.grant'; tenantId: string; projectId?: string | null; entityType: EdgeSyncEntityType; entityId: string; version: number }
  | { type: 'edge.sync.policy'; tenantId: string; projectId?: string | null; scopeKey: string; roleName: string }
  | { type: 'edge.sync.schema'; tenantId: string; projectId?: string | null; schemaId: string }
  | { type: 'edge.sync.sub_tenant_purge'; tenantId: string; projectId?: string | null; subTenantId: string; contentMode: 'reassign' | 'delete' }
  | { type: 'edge.sync.reconcile'; tenantId: string; projectId?: string | null; reason: 'initial' | 'manual' | 'scheduled' }
  /**
   * Registration-link lifecycle for the Edge-DB verification layer. Opaque
   * to Core: Core only knows link/user identifiers; the consumer (plugin)
   * resolves the link's Edge-DB binding and writes the verification rows.
   */
  | { type: 'edge.sync.registration'; tenantId: string; linkId: string; event: 'accepted' | 'revoked'; userId?: string | null; subTenantId?: string | null };

/**
 * Enqueue any message onto the core-owned edge-sync queue.
 * Returns `true` when the message was sent, `false` when the binding is
 * absent or the send failed — caller-facing surfaces (e.g. the plugin
 * sync button) use this to fail gracefully instead of reporting success.
 * Background emission paths (provisioning, scheduled sweep) treat `false`
 * as best-effort: the reconcile sweep is the backstop (invariant ED-9).
 */
export async function enqueueCoreQueueMessage(env: Env, payload: EdgeSyncMessage | Record<string, unknown>): Promise<boolean> {
  if (!env.EDGE_SYNC_QUEUE) return false;
  try {
    await env.EDGE_SYNC_QUEUE.send(payload);
    return true;
  } catch (error) {
    console.error('[queue] enqueueCoreQueueMessage failed:', error);
    return false;
  }
}

// ─── Outbox → queue drain (write-time webhook flush) ────────────────────────

export interface OutboxRow {
  id: number;
  message: unknown;
}

/**
 * Drain pending `public.edge_sync_outbox` rows onto the queue.
 *
 * Claiming uses FOR UPDATE SKIP LOCKED so concurrent drains (two isolates,
 * retried cron) never double-enqueue; rows are marked sent AFTER the send
 * resolves — a crash between send and mark re-sends once (idempotent on the
 * consumer side via the version guard / replace semantics).
 *
 * @returns the number of enqueued messages.
 */
export async function drainEdgeSyncOutbox(env: Env, admin: Awaited<ReturnType<typeof import('./supabase').createSupabaseAdminClient>>): Promise<number> {
  if (!env.EDGE_SYNC_QUEUE) return 0;

  // Row-level locks are held by the transaction until commit — the Supabase
  // client runs each statement in autocommit mode, so claim + mark must use
  // a single RPC-style transaction. Instead of relying on client-side
  // transactions, claim by UPDATE ... WHERE id IN (SELECT ... FOR UPDATE
  // SKIP LOCKED) is not expressible via PostgREST; the drain therefore uses
  // the atomic claim RPC `public.claim_edge_sync_outbox(limit)` which locks
  // and returns the claimed rows in one round-trip.
  const { data: claimed, error: claimError } = await admin
    .rpc('claim_edge_sync_outbox', { p_limit: 100 });
  if (claimError) {
    console.error('[queue] outbox claim failed:', claimError);
    return 0;
  }
  const rows = (claimed ?? []) as Array<{ id: number; message: unknown }>;
  if (rows.length === 0) return 0;

  let enqueued = 0;
  const failedIds: number[] = [];
  for (const row of rows) {
    try {
      await env.EDGE_SYNC_QUEUE.send(row.message);
      enqueued += 1;
    } catch (error) {
      console.error(`[queue] outbox row ${row.id} enqueue failed:`, error);
      failedIds.push(row.id);
    }
  }

  // Mark sent rows; failed rows stay pending for the next drain (retry).
  const sentIds = rows.map((r) => r.id).filter((id) => !failedIds.includes(id));
  if (sentIds.length > 0) {
    const { error: markError } = await admin
      .rpc('mark_edge_sync_outbox_sent', { p_ids: sentIds });
    if (markError) {
      console.error('[queue] outbox mark-sent failed (rows will re-send once):', markError);
    }
  }
  return enqueued;
}

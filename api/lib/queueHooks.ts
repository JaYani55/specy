import type { Env, ExecutionContext } from './supabase';

/**
 * Queue message hook contract.
 *
 * Plugins register handlers for the `queue.message` target to process
 * messages delivered by Cloudflare Queues. The core dispatches each
 * message to all registered handlers via ctx.waitUntil().
 *
 * EUPL note: this is a hook interface — plugins implement handlers
 * without modifying core queue dispatch logic.
 */

/**
 * Core hook target: `queue.message`
 * Scope: api · Kind: observer · Status: wired
 * Dispatch: api/index.ts → queue() handler (one dispatch per message, error-isolated)
 * Context: QueueMessageHookContext — { message: unknown, env, ctx: ExecutionContext }
 *
 * Processes a Cloudflare Queues message. One dispatch per message to all
 * registered handlers; each handler runs error-isolated via ctx.waitUntil
 * and handler failures never break other handlers or the batch ackAll().
 */
export const QUEUE_MESSAGE_HOOK = 'queue.message';

/**
 * Core hook target: `system.scheduled`
 * Scope: api · Kind: observer · Status: wired
 * Dispatch: api/index.ts `scheduled()` — every Worker cron tick (wrangler.jsonc
 *   triggers.crons = every minute), after the core-internal edge-sync outbox
 *   drain has been kicked off via ctx.waitUntil.
 * Context: ScheduledHookContext — { cron: string, env, ctx }: one dispatch
 *   per cron tick to every registered hook, error-isolated (a failing hook
 *   never blocks the others or the drain). Used for plugin sweeps (e.g.
 *   Edge-DB reconcile, knowledge-base sync processing).
 */
export const SYSTEM_SCHEDULED_HOOK = 'system.scheduled';

export interface ScheduledHookContext {
  /** The matching cron pattern ("* * * * *" today). */
  cron: string;
  /** The Worker environment bindings. */
  env: Env;
  /** The execution context for waitUntil(). */
  ctx: ExecutionContext;
}

export interface QueueMessageHookContext {
  /** The queue message body (structured clone compatible). */
  message: unknown;
  /** The Worker environment bindings. */
  env: Env;
  /** The execution context for waitUntil(). */
  ctx: ExecutionContext;
}
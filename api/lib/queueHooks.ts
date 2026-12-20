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
 * Scope: api · Kind: observer · Status: declared
 * Dispatch: — (the core scheduled() handler does not fan out to registered hooks yet)
 * Context: — (to be defined with the dispatch point, e.g. ScheduledHookContext)
 *
 * Reserved: cron-triggered scheduled processing (e.g. pending knowledge-base
 * sync/embedding jobs). Declared by plugins (hook_metadata) but not wired.
 */
export const SYSTEM_SCHEDULED_HOOK = 'system.scheduled';

export interface QueueMessageHookContext {
  /** The queue message body (structured clone compatible). */
  message: unknown;
  /** The Worker environment bindings. */
  env: Env;
  /** The execution context for waitUntil(). */
  ctx: ExecutionContext;
}
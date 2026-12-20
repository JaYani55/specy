import type { PluginHookContribution } from '../../src/types/plugin';
import { getRegisteredApiPluginHooks } from '../plugin-hooks';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RuntimeActionCallerRef } from './runtimeActionGuards';

/**
 * Core hook target: `runtime.action.invoke`
 * Scope: api · Kind: transform (chain breaks on `handled`) · Status: wired
 * Dispatch: api/lib/runtimeActionHooks.ts → invokeRuntimeActionHandler() ← api/routes/runtimeActions.ts
 * Context: RuntimeActionInvokeContext — { env, installationId, provider, target, input, session, supabase, handled, result?, error? }
 *
 * Executes a runtime (Tier 1/Tier 2) action on behalf of a tenant-scoped
 * caller. The core action router performs ALL boundary enforcement (root
 * scope, installation allowlist, contract schema validation, entitlement,
 * quota — see runtimeActionGuards) before dispatching here; handlers run
 * with the caller's user-scoped RLS client and a hard 5s timeout. The first
 * handler that sets `handled: true` wins and the chain breaks.
 */
export const RUNTIME_ACTION_INVOKE_HOOK = 'runtime.action.invoke';

export interface RuntimeActionInvokeContext {
  env: Record<string, unknown>;
  installationId: string;
  provider: string;
  target: string;
  input: Record<string, unknown>;
  /** Verified, root-scoped caller reference (K9/K10 enforced upstream). */
  session: RuntimeActionCallerRef;
  /** User-scoped Supabase client (RLS active) — handlers MUST NOT escalate. */
  supabase: SupabaseClient;
  handled: boolean;
  result: unknown;
  error: string | null;
}

const DEFAULT_HOOK_ORDER = 100;

function sortHooks<TContext>(
  hooks: Array<Pick<PluginHookContribution<TContext>, 'order' | 'handler'>>,
): Array<Pick<PluginHookContribution<TContext>, 'order' | 'handler'>> {
  return [...hooks].sort((left, right) => (left.order ?? DEFAULT_HOOK_ORDER) - (right.order ?? DEFAULT_HOOK_ORDER));
}

/**
 * Dispatch a runtime action to the registered build-time plugin handlers.
 * The chain breaks on the first handler that claims the call (`handled`).
 */
export async function invokeRuntimeActionHandler(context: RuntimeActionInvokeContext): Promise<RuntimeActionInvokeContext> {
  let nextContext = context;

  const hooks = sortHooks(
    getRegisteredApiPluginHooks().filter((hook) => hook.target === RUNTIME_ACTION_INVOKE_HOOK) as Array<
      Pick<PluginHookContribution<RuntimeActionInvokeContext>, 'order' | 'handler'>
    >,
  );

  for (const hook of hooks) {
    nextContext = (await hook.handler(nextContext)) as RuntimeActionInvokeContext;
    if (nextContext.handled) break;
  }

  return nextContext;
}

/** Hard execution budget for one runtime action dispatch. */
export const RUNTIME_ACTION_TIMEOUT_MS = 5_000;

/**
 * Run the dispatch with a hard timeout (fault isolation: a hanging handler
 * must never hang the caller's request).
 */
export async function invokeRuntimeActionWithTimeout(
  context: RuntimeActionInvokeContext,
  timeoutMs: number = RUNTIME_ACTION_TIMEOUT_MS,
): Promise<RuntimeActionInvokeContext> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('runtime_action_timeout')), timeoutMs);
  });

  try {
    return (await Promise.race([invokeRuntimeActionHandler(context), timeout])) as RuntimeActionInvokeContext;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

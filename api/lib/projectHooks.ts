import type { VerifiedAuthSession } from './auth.ts';
import { withBindingTimeout } from './bindingValidation.ts';
import type {
  ProjectLifecycleDecision,
  ProjectLifecycleHookContext,
  ProjectResourceDescription,
  SafeProjectDto,
  SafeProjectResourceSummary,
} from './projectTypes.ts';

/**
 * Core hook target: `projects.lifecycle`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/projectHooks.ts runProjectLifecycleHooks() ← api/lib/projectLifecycle.ts
 * Context: ProjectLifecycleHookContext — action, safe project/actor/resources plus returned decisions/descriptions
 *
 * Build-time only, read-only resource descriptions and archive/delete preflight.
 * Handlers return additive decisions/descriptions; mutations are forbidden.
 */
export const PROJECTS_LIFECYCLE_HOOK = 'projects.lifecycle';

const MAX_HANDLERS = 20;
const MAX_ADDITIONS = 100;

export interface ProjectLifecycleHookResult {
  decisions: ProjectLifecycleDecision[];
  descriptions: ProjectResourceDescription[];
  failed: boolean;
}

export interface ProjectLifecycleHookContribution {
  pluginId: string;
  order?: number;
  handler: (context: ProjectLifecycleHookContext & { signal: AbortSignal }) =>
    | Partial<ProjectLifecycleHookContext>
    | void
    | Promise<Partial<ProjectLifecycleHookContext> | void>;
}

function safeDecision(pluginId: string, decision: ProjectLifecycleDecision): ProjectLifecycleDecision {
  return {
    pluginId,
    allowed: decision.allowed === true,
    code: String(decision.code ?? 'lifecycle_denied').slice(0, 80),
    message: String(decision.message ?? 'Die Plugin-Prüfung ist fehlgeschlagen.').slice(0, 500),
    resourceRefs: Array.isArray(decision.resourceRefs)
      ? decision.resourceRefs.slice(0, 100).map((ref) => String(ref).slice(0, 256))
      : undefined,
  };
}

function safeDescription(pluginId: string, description: ProjectResourceDescription): ProjectResourceDescription {
  return {
    pluginId,
    label: String(description.label ?? 'Ressourceninformationen nicht verfügbar.').slice(0, 500),
    status: description.status === 'available' ? 'available' : 'unavailable',
  };
}

export async function runProjectLifecycleHooks(input: {
  action: ProjectLifecycleHookContext['action'];
  project: SafeProjectDto;
  actor: VerifiedAuthSession;
  resources: SafeProjectResourceSummary;
  signal?: AbortSignal;
  /** Test/embedding seam; production defaults to the generated build-time registry. */
  hooks?: ProjectLifecycleHookContribution[];
  timeoutMs?: number;
}): Promise<ProjectLifecycleHookResult> {
  const registered = input.hooks ?? (await import('../plugin-hooks.ts')).getRegisteredApiPluginHooks()
    .filter((hook) => hook.target === PROJECTS_LIFECYCLE_HOOK)
    .map((hook) => ({
      pluginId: hook.pluginId ?? 'unknown',
      order: hook.order,
      handler: hook.handler as ProjectLifecycleHookContribution['handler'],
    }));
  const hooks = registered
    .sort((left, right) => (left.order ?? 100) - (right.order ?? 100))
    .slice(0, MAX_HANDLERS);
  const decisions: ProjectLifecycleDecision[] = [];
  const descriptions: ProjectResourceDescription[] = [];
  let failed = registered.length > MAX_HANDLERS;
  if (failed) {
    if (input.action === 'describeResources') {
      descriptions.push({ pluginId: 'core', label: 'Ressourceninformationen nicht verfügbar.', status: 'unavailable' });
    } else {
      decisions.push({
        pluginId: 'core',
        allowed: false,
        code: 'lifecycle_hook_budget',
        message: 'Zu viele Lebenszyklus-Plugins. Der Vorgang wurde aus Sicherheitsgründen abgebrochen.',
      });
    }
  }

  for (const hook of hooks) {
    const pluginId = hook.pluginId ?? 'unknown';
    const context: ProjectLifecycleHookContext = {
      action: input.action,
      project: input.project,
      actor: input.actor,
      resources: input.resources,
      decisions: [],
      descriptions: [],
    };
    try {
      const returned = await withBindingTimeout(input.signal ?? new AbortController().signal, input.timeoutMs ?? 5_000, async (signal) =>
        hook.handler({ ...context, signal }));
      const additions = returned && typeof returned === 'object' ? returned : context;
      const nextDecisions = Array.isArray(additions.decisions) ? additions.decisions : context.decisions;
      const nextDescriptions = Array.isArray(additions.descriptions) ? additions.descriptions : context.descriptions;
      if (nextDecisions.length > MAX_ADDITIONS || nextDescriptions.length > MAX_ADDITIONS) {
        throw new Error('lifecycle addition budget exceeded');
      }
      decisions.push(...nextDecisions.map((decision) => safeDecision(pluginId, decision)));
      descriptions.push(...nextDescriptions.map((description) => safeDescription(pluginId, description)));
      if (decisions.length + descriptions.length > MAX_ADDITIONS) {
        throw new Error('lifecycle addition budget exceeded');
      }
    } catch {
      failed = true;
      if (input.action === 'describeResources') {
        descriptions.push({ pluginId, label: 'Ressourceninformationen nicht verfügbar.', status: 'unavailable' });
      } else {
        decisions.push({
          pluginId,
          allowed: false,
          code: 'lifecycle_hook_failed',
          message: 'Eine Plugin-Prüfung ist fehlgeschlagen. Der Vorgang wurde aus Sicherheitsgründen abgebrochen.',
        });
      }
    }
  }
  return { decisions, descriptions, failed };
}

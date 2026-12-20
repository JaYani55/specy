import type { PluginHookContribution } from '../../src/types/plugin';
import type { VerifiedAuthSession } from './auth';
import { getRegisteredApiPluginHooks } from '../plugin-hooks';

export interface KnowledgeBaseSyncSourceDescriptor {
  key: string;
  entityType: string;
  description?: string;
  pathPattern: string;
}

export interface KnowledgeBasePromptSection {
  key: string;
  title: string;
  content: string;
}

export interface KnowledgeBaseSettingsSection {
  key: string;
  title: string;
  description?: string;
  fields: Array<{
    key: string;
    label: string;
    type: 'boolean' | 'text' | 'number';
    defaultValue: unknown;
  }>;
}

export interface KnowledgeBaseSyncSourcesHookContext {
  auth: VerifiedAuthSession;
  tenantId: string;
  sources: KnowledgeBaseSyncSourceDescriptor[];
}

export interface KnowledgeBasePromptContextHookContext {
  auth: VerifiedAuthSession;
  tenantId: string;
  sections: KnowledgeBasePromptSection[];
}

export interface KnowledgeBaseSettingsHookContext {
  auth: VerifiedAuthSession;
  tenantId: string;
  sections: KnowledgeBaseSettingsSection[];
  defaults: Record<string, unknown>;
}

export interface KnowledgeBaseVisibilityHookContext {
  auth: VerifiedAuthSession;
  tenantId: string;
  visible: boolean;
}

export interface KnowledgeBaseSyncInvokeHookContext {
  auth: VerifiedAuthSession;
  sourceTable: string;
  sourceRecordId: string;
  tenantId?: string | null;
  handled: boolean;
  result?: unknown;
  error?: string | null;
}

export interface KnowledgeBaseEntityAction {
  key: string;
  label: string;
  icon?: string;
  onInvoke: () => Promise<void>;
}

export interface KnowledgeBaseEntityActionsHookContext {
  entityType: 'page' | 'form' | 'object' | 'event';
  entityId: string;
  tenantId?: string | null;
  userRoles: string[];
  actions: KnowledgeBaseEntityAction[];
}

export interface KnowledgeBaseAfterCreateHookContext {
  entityType: 'page' | 'form' | 'object' | 'event';
  entityId: string;
  tenantId?: string | null;
}

/**
 * Core hook target: `knowledgeBase.sync.sources`
 * Scope: api · Kind: transform · Status: unwired
 * Dispatch: — collector collectKnowledgeBaseSyncSources() exists here, no core call site
 * Context: KnowledgeBaseSyncSourcesHookContext — { auth, tenantId, sources }
 *
 * Intended: lets plugins declare core data sources they mirror into their
 * knowledge base. Collector exists, no core call site yet.
 */
export const KNOWLEDGE_BASE_SYNC_SOURCES_HOOK = 'knowledgeBase.sync.sources';

/**
 * Core hook target: `knowledgeBase.prompt.context`
 * Scope: api · Kind: transform · Status: unwired
 * Dispatch: — collector collectKnowledgeBasePromptSections() exists here, no core call site
 * Context: KnowledgeBasePromptContextHookContext — { auth, tenantId, sections }
 *
 * Intended: lets plugins append prompt context sections describing the
 * knowledge-base layout. Collector exists, no core call site yet.
 */
export const KNOWLEDGE_BASE_PROMPT_CONTEXT_HOOK = 'knowledgeBase.prompt.context';

/**
 * Core hook target: `knowledgeBase.settings.sections`
 * Scope: api · Kind: transform · Status: unwired
 * Dispatch: — collector collectKnowledgeBaseSettings() exists here, no core call site
 * Context: KnowledgeBaseSettingsHookContext — { auth, tenantId, sections, defaults }
 *
 * Intended: lets plugins contribute knowledge-base configuration sections.
 * Collector exists, no core call site yet.
 */
export const KNOWLEDGE_BASE_SETTINGS_HOOK = 'knowledgeBase.settings.sections';

/**
 * Core hook target: `knowledgeBase.settings.visibility`
 * Scope: api · Kind: transform · Status: unwired
 * Dispatch: — collector checkKnowledgeBaseVisibility() exists here, no core call site
 * Context: KnowledgeBaseVisibilityHookContext — { auth, tenantId, visible }
 *
 * Intended: lets plugins veto knowledge-base visibility. Collector exists,
 * no core call site yet.
 */
export const KNOWLEDGE_BASE_VISIBILITY_HOOK = 'knowledgeBase.settings.visibility';

/**
 * Core hook target: `knowledgeBase.sync.invoke`
 * Scope: api · Kind: transform (chain breaks on `handled`) · Status: wired
 * Dispatch: api/routes/knowledgeBase.ts (filters registered hooks manually)
 * Context: KnowledgeBaseSyncInvokeHookContext — { auth, sourceTable, sourceRecordId, tenantId?, handled, result?, error? }
 *
 * Claims a knowledge-base sync event. The first handler that sets
 * `handled: true` wins and the chain breaks; result/error are carried back
 * to the caller.
 */
export const KNOWLEDGE_BASE_SYNC_INVOKE_HOOK = 'knowledgeBase.sync.invoke';

// knowledgeBase.entity.actions / knowledgeBase.entity.afterCreate are
// UI-scope targets — their annotated definitions live in
// src/lib/coreHookTargets.ts. These duplicates stay unannotated so the
// registry keeps exactly one definition per target.
export const KNOWLEDGE_BASE_ENTITY_ACTIONS_HOOK = 'knowledgeBase.entity.actions';
export const KNOWLEDGE_BASE_AFTER_CREATE_HOOK = 'knowledgeBase.entity.afterCreate';

const DEFAULT_HOOK_ORDER = 100;

function sortHooks<TContext>(
  hooks: Array<Pick<PluginHookContribution<TContext>, 'order' | 'handler'>>,
): Array<Pick<PluginHookContribution<TContext>, 'order' | 'handler'>> {
  return [...hooks].sort((left, right) => (left.order ?? DEFAULT_HOOK_ORDER) - (right.order ?? DEFAULT_HOOK_ORDER));
}

function getApiPluginHooks(target: string): PluginHookContribution[] {
  return getRegisteredApiPluginHooks().filter((hook) => hook.target === target);
}

export async function collectKnowledgeBaseSyncSources(
  context: KnowledgeBaseSyncSourcesHookContext,
): Promise<KnowledgeBaseSyncSourceDescriptor[]> {
  let nextContext = context;

  for (const hook of sortHooks(getApiPluginHooks(KNOWLEDGE_BASE_SYNC_SOURCES_HOOK))) {
    nextContext = await hook.handler(nextContext) as KnowledgeBaseSyncSourcesHookContext;
  }

  return nextContext.sources;
}

export async function collectKnowledgeBasePromptSections(
  context: KnowledgeBasePromptContextHookContext,
): Promise<KnowledgeBasePromptSection[]> {
  let nextContext = context;

  for (const hook of sortHooks(getApiPluginHooks(KNOWLEDGE_BASE_PROMPT_CONTEXT_HOOK))) {
    nextContext = await hook.handler(nextContext) as KnowledgeBasePromptContextHookContext;
  }

  return nextContext.sections;
}

export async function collectKnowledgeBaseSettings(
  context: KnowledgeBaseSettingsHookContext,
): Promise<KnowledgeBaseSettingsHookContext> {
  let nextContext = context;

  for (const hook of sortHooks(getApiPluginHooks(KNOWLEDGE_BASE_SETTINGS_HOOK))) {
    nextContext = await hook.handler(nextContext) as KnowledgeBaseSettingsHookContext;
  }

  return nextContext;
}

export async function checkKnowledgeBaseVisibility(
  context: KnowledgeBaseVisibilityHookContext,
): Promise<boolean> {
  let nextContext = context;

  for (const hook of sortHooks(getApiPluginHooks(KNOWLEDGE_BASE_VISIBILITY_HOOK))) {
    nextContext = await hook.handler(nextContext) as KnowledgeBaseVisibilityHookContext;
  }

  return nextContext.visible;
}
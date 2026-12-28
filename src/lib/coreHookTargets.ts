/**
 * Shared UI-scope core hook target constants.
 *
 * Every core hook target is declared exactly once in code, annotated with a
 * structured comment block (parsed by `scripts/sync-core-hooks.mjs` and
 * projected into the `public.core_hooks` registry — see
 * specs/platform/core-hooks-registry.md). Targets whose dispatch modules own a
 * natural home keep their constant there (e.g. `defaultLandingService.ts`);
 * targets dispatched from several unrelated modules live here.
 *
 * Rule: dispatch call sites reference these constants — never raw string
 * literals. `npm run hooks:sync -- --lint` (predev/prebuild) enforces this.
 */

/**
 * Core hook target: `knowledgeBase.entity.actions`
 * Scope: ui · Kind: transform · Status: wired
 * Dispatch: src/components/entity-actions/EntityActionsRow.tsx
 * Context: KnowledgeBaseEntityActionsHookContext — { entityType, entityId, tenantId?, userRoles, actions }
 *
 * Adds row-level knowledge-base actions for an entity (page/form/object).
 * Handlers receive the entity reference and the current action list and
 * return the extended action list.
 */
export const KNOWLEDGE_BASE_ENTITY_ACTIONS_HOOK = 'knowledgeBase.entity.actions';

/**
 * Core hook target: `knowledgeBase.entity.afterCreate`
 * Scope: ui · Kind: transform · Status: wired
 * Dispatch: src/features/page-builder/SchemaContentEditor.tsx, src/pages/CreateEvent.tsx, src/pages/FormEditor.tsx, src/pages/ObjectEditor.tsx
 * Context: KnowledgeBaseAfterCreateHookContext — { entityType: 'page' | 'form' | 'object' | 'event', entityId, tenantId? }
 *
 * Notifies plugins after a knowledge-base-tracked entity was created so they
 * can ingest the new entity into their knowledge base.
 */
export const KNOWLEDGE_BASE_AFTER_CREATE_HOOK = 'knowledgeBase.entity.afterCreate';

/**
 * Core hook target: `workspace.organization`
 * Scope: ui · Kind: transform · Status: declared
 * Dispatch: — (no core dispatch point yet)
 * Context: — (to be defined with the dispatch point)
 *
 * Reserved for a plugin-provided organization/workspace administration
 * surface. Declared by plugins (hook_metadata) but not wired: the org admin
 * surface is currently provided via plugin routes/admin sections instead.
 */
export const WORKSPACE_ORGANIZATION_HOOK = 'workspace.organization';

/**
 * Core hook target: `projects.sections`
 * Scope: ui · Kind: transform · Status: wired
 * Dispatch: src/components/projects/ProjectSections.tsx
 * Context: ProjectsSectionsHookContext — { project: SafeProjectDto, capabilities, sections: ProjectSectionDescriptor[] };
 * descriptor gates: requiredCapability? and requiredRole? (minimum platform tier or exact custom role)
 *
 * Build-time trusted React configuration cards for the Core project detail page.
 * This is not a runtime tier slot and never exposes service-role clients or secrets.
 */
export const PROJECTS_SECTIONS_HOOK = 'projects.sections';

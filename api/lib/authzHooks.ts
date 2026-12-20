import { getRegisteredApiPluginHooks } from '../plugin-hooks';
import type { VerifiedAuthSession } from './auth';

/**
 * Plugin authorization hook system (RBAC Rework Phase C item 10).
 *
 * Core-provided authz layer so plugin↔core overlaps are handled exclusively
 * through hooks — never by importing core internals or by inlining role
 * literals in plugin code (EUPL boundary: plugins depend only on the SHAPE of
 * these interfaces).
 *
 * Targets (registered in specs/agents/plugin-hooks.md §2 — the authoritative
 * registry; `npm run build` fails when a dispatched target is undocumented):
 *
 *   authz.session.enrich (api, transform)
 *     Context: { userId, roles, tenantId, subTenantId, tenantRoles,
 *                isTenantAdmin, enrichment }.
 *     Plugins attach plugin-scoped flags consumed by their own routes.
 *     Core NEVER consumes the enrichment — it is opaque to core guards.
 *
 *   authz.access.decide (api, transform)
 *     Context: { surface, action, tenantId, resource, allowed }.
 *     Dispatched from the shared guards. BOUNDARY RULE: plugins contribute
 *     decisions only for surfaces they own (`surface.startsWith('plugin:')`);
 *     core surfaces are decided by core alone and plugin denials for them are
 *     ignored.
 */
/**
 * Core hook target: `authz.session.enrich`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/authzHooks.ts → runAuthzSessionEnrich() (call sites attach the enrichment to plugin-facing request contexts)
 * Context: AuthzSessionEnrichContext — { userId, roles, tenantId, subTenantId, tenantRoles, isTenantAdmin, enrichment }
 *
 * Lets plugins attach plugin-scoped flags to a verified auth session. Core
 * never consumes the enrichment — plugins read it in their own routes.
 * Failures fail closed (empty enrichment) and are logged.
 */
export const AUTHZ_SESSION_ENRICH_HOOK = 'authz.session.enrich';

/**
 * Core hook target: `authz.access.decide`
 * Scope: api · Kind: transform · Status: wired
 * Dispatch: api/lib/authzHooks.ts → runAuthzAccessDecide() (dispatched from the shared guards)
 * Context: AuthzAccessDecideContext — { surface, action: 'read' | 'write' | 'admin', tenantId, resource: { kind, id? }, allowed }
 *
 * Lets plugins contribute access decisions for surfaces they own
 * (`plugin:<plugin-id>:<surface>`). Plugin decisions on core surfaces are
 * ignored (warn + no-op), and a plugin grant can never override a core
 * denial.
 */
export const AUTHZ_ACCESS_DECIDE_HOOK = 'authz.access.decide';

export interface AuthzSessionEnrichContext {
  userId: string | null;
  roles: string[];
  tenantId: string | null;
  subTenantId: string | null;
  tenantRoles: string[];
  isTenantAdmin: boolean;
  /** Plugin-scoped flags; opaque to core. */
  enrichment: Record<string, unknown>;
}

export interface AuthzAccessDecideContext {
  /** Surface identifier — core surfaces use bare names, plugin surfaces are
   *  namespaced `plugin:<plugin-id>:<surface>`. */
  surface: string;
  action: 'read' | 'write' | 'admin';
  tenantId: string | null;
  resource: { kind: string; id?: string | null };
  /** Start value: core's own decision. Plugins may only flip it for their own
   *  surfaces (boundary rule). */
  allowed: boolean;
}

function sortedHooks(target: string) {
  return getRegisteredApiPluginHooks()
    .filter((hook) => hook.target === target)
    .sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}

/**
 * Dispatch `authz.session.enrich` after session verification. Core never reads
 * the enrichment; plugins consume it in their own routes via the request
 * context they build themselves.
 */
export async function runAuthzSessionEnrich(
  auth: VerifiedAuthSession,
): Promise<AuthzSessionEnrichContext> {
  const context: AuthzSessionEnrichContext = {
    userId: auth.userId,
    roles: auth.roles,
    tenantId: auth.tenantId,
    subTenantId: auth.subTenantId,
    tenantRoles: auth.tenantRoles,
    isTenantAdmin: auth.isTenantAdmin,
    enrichment: {},
  };

  for (const hook of sortedHooks(AUTHZ_SESSION_ENRICH_HOOK)) {
    try {
      const result = (await hook.handler(context)) as AuthzSessionEnrichContext | undefined;
      if (result && result.enrichment && result.enrichment !== context.enrichment) {
        context.enrichment = result.enrichment;
      }
    } catch (error) {
      // Fail-closed for enrichment: a broken plugin hook never grants anything
      // — the enrichment is simply absent.
      console.error(`[authzHooks] ${AUTHZ_SESSION_ENRICH_HOOK} handler failed:`, error instanceof Error ? error.message : error);
    }
  }

  return context;
}

/**
 * Dispatch `authz.access.decide`. Boundary rule: plugin decisions apply only
 * to surfaces the plugin owns (`plugin:` namespace); a plugin denial for a
 * core surface is ignored, and a plugin grant can never override a core denial.
 */
export async function runAuthzAccessDecide(
  context: AuthzAccessDecideContext,
): Promise<AuthzAccessDecideContext> {
  const isPluginSurface = context.surface.startsWith('plugin:');

  for (const hook of sortedHooks(AUTHZ_ACCESS_DECIDE_HOOK)) {
    try {
      const result = (await hook.handler(context)) as AuthzAccessDecideContext | undefined;
      if (result && typeof result.allowed === 'boolean' && result.allowed !== context.allowed) {
        if (isPluginSurface) {
          context.allowed = result.allowed;
        } else {
          console.warn(
            `[authzHooks] ${AUTHZ_ACCESS_DECIDE_HOOK}: plugin attempted to decide core surface "${context.surface}" — ignored (boundary rule).`,
          );
        }
      }
    } catch (error) {
      console.error(`[authzHooks] ${AUTHZ_ACCESS_DECIDE_HOOK} handler failed:`, error instanceof Error ? error.message : error);
    }
  }

  return context;
}

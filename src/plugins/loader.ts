/**
 * Plugin Loader
 *
 * Provides helpers for consuming registeredPlugins inside the app.
 * The router and sidebar import from here — they never touch registry.ts directly.
 */

import registeredPlugins from './registry';
import { pluginClaimMatches } from './claimMatching';
import { hasRoleOrAbove } from './roleHierarchy';
import type {
  PluginAdminSection,
  PluginAdminSectionPage,
  PluginApiMetadata,
  PluginApiRouteMetadata,
  PluginCapabilityDescriptor,
  PluginDefinition,
  PluginFeatureFlag,
  PluginHookContribution,
  PluginRoute,
  PluginSidebarItem,
} from '@/types/plugin';

export interface PluginSidebarTreeItem extends PluginSidebarItem {
  children: PluginSidebarTreeItem[];
}

/**
 * Per-browser feature flag values (see @/contexts/FeatureFlagsContext).
 * Only flags referenced by plugin route/sidebar `featureFlag` declarations
 * are consumed here. When `featureFlags` is omitted entirely, all flags are
 * treated as enabled (fail-open) so non-flag-aware callers are unaffected.
 */
export type PluginFeatureFlagState = Partial<Record<PluginFeatureFlag, boolean>>;

function isFlagEnabled(
  flag: PluginFeatureFlag | undefined,
  featureFlags?: PluginFeatureFlagState,
): boolean {
  if (!flag) return true;
  if (!featureFlags) return true;
  return featureFlags[flag] === true;
}

/**
 * Per-plugin role-visibility override (Chunk 1.7 §2.7/D43), keyed by plugin id:
 * `null` value = plugin-declared `access.anyRole` baseline; `[]` (empty
 * array) = visible to every authenticated account; non-empty = any-of match
 * against `user_roles`. Managed by super-admins (PATCH
 * /api/plugins/:slug/visibility).
 */
export type PluginVisibilityOverrides = Record<string, string[] | null>;

/**
 * Resolves the effective role requirement for one plugin route/sidebar item.
 *
 * A route/item-level `requiredRole` is the AUTHORITATIVE gate (declared
 * intent — ProtectedRoute would enforce it at render anyway); the
 * plugin-level `access.anyRole` baseline (or the D43 operator override) is
 * the FALLBACK for contributions without their own role. This un-breaks
 * mixed-audience plugins: a plugin whose strictest route is super-admin must
 * not hide its user-level routes (e.g. /admin/organization) from plain
 * users — the blanket gate produced 404s for the core-hardcoded switcher
 * link (2026-12-22 onboarding/organization UX fixes).
 */
function resolveContributionRoles(
  declaredRole: string | undefined,
  baseline: string[] | undefined,
): string[] | undefined {
  if (declaredRole) return [declaredRole];
  return baseline;
}

function resolveBaseline(
  plugin: PluginDefinition,
  visibilityOverrides?: PluginVisibilityOverrides,
): string[] | undefined {
  const override = visibilityOverrides?.[plugin.id];
  return override !== undefined && override !== null ? override : plugin.access?.anyRole;
}

function rolesMatch(required: string[] | undefined, userRoles?: string[]): boolean {
  if (!required?.length) return true;
  // requiredRole is a MINIMUM TIER (same semantics as ProtectedRoute's
  // usePermissions().hasRole) — 'user' is satisfied by admin/super-admin
  // too. Exact any-of matching here locked super-admins out of
  // requiredRole-'user' plugin routes (regression 2026-12-22, fixed by the
  // shared roleHierarchy module).
  return required.some((role) => hasRoleOrAbove(role, userRoles));
}

export function isPluginAccessible(
  plugin: PluginDefinition,
  userRoles?: string[],
  tokenClaims?: Record<string, unknown> | null,
  visibilityOverrides?: PluginVisibilityOverrides,
): boolean {
  // Operator override REPLACES the plugin-declared baseline (the operator's
  // explicit choice wins; D43). null/undefined = no override → baseline;
  // empty array = no role requirement (all authenticated); non-empty = any-of.
  const override = visibilityOverrides?.[plugin.id];
  const requiredRoles = override !== undefined && override !== null
    ? override
    : plugin.access?.anyRole;
  if (requiredRoles?.length) {
    if (!userRoles?.length || !requiredRoles.some((role) => userRoles.includes(role))) {
      return false;
    }
  }

  // Claim matching stays plugin-declared — the override never relaxes it.
  const requiredClaims = plugin.access?.claims;
  if (requiredClaims && Object.keys(requiredClaims).length > 0) {
    if (!pluginClaimMatches(plugin.id, requiredClaims, tokenClaims)) return false;
  }

  return true;
}

/**
 * Returns all page routes contributed by installed+registered plugins.
 * Used in App.tsx to render dynamic <Route> elements.
 *
 * Gating is per-route: a route's own `requiredRole` wins; routes without one
 * fall back to the plugin-level baseline (`access.anyRole` or the D43
 * override). Plugin-level `access.claims` still applies to every route.
 */
export function getPluginRoutes(
  userRoles?: string[],
  featureFlags?: PluginFeatureFlagState,
  visibilityOverrides?: PluginVisibilityOverrides,
): PluginRoute[] {
  return registeredPlugins.flatMap((plugin) =>
    plugin.routes
      .filter((route) => isFlagEnabled(route.featureFlag, featureFlags))
      .filter((route) => {
        const required = resolveContributionRoles(route.requiredRole, resolveBaseline(plugin, visibilityOverrides));
        if (!rolesMatch(required, userRoles)) return false;
        const requiredClaims = plugin.access?.claims;
        if (requiredClaims && Object.keys(requiredClaims).length > 0) {
          if (!pluginClaimMatches(plugin.id, requiredClaims, null)) return false;
        }
        return true;
      }),
  );
}

/**
 * Returns public (unauthenticated) page routes contributed by plugins.
 * These are rendered by App.tsx outside the authenticated layout.
 */
export function getPluginPublicRoutes(): PluginRoute[] {
  return registeredPlugins.flatMap((plugin) => plugin.publicRoutes ?? []);
}

/**
 * Returns all sidebar items contributed by plugins, optionally filtered by group.
 * @param group  If provided, only returns items from that group.
 */
export function getPluginSidebarItems(
  group?: 'main' | 'admin',
  userRoles?: string[],
  featureFlags?: PluginFeatureFlagState,
  visibilityOverrides?: PluginVisibilityOverrides,
): PluginSidebarItem[] {
  const items = registeredPlugins.flatMap((plugin) =>
    plugin.sidebarItems
      .filter((item) => isFlagEnabled(item.featureFlag, featureFlags))
      .filter((item) =>
        rolesMatch(
          resolveContributionRoles(item.requiredRole, resolveBaseline(plugin, visibilityOverrides)),
          userRoles,
        ),
      ),
  );

  if (group) return items.filter((item) => item.group === group);
  return items;
}

export function getPluginSidebarTree(
  group?: 'main' | 'admin',
  userRoles?: string[],
  featureFlags?: PluginFeatureFlagState,
  visibilityOverrides?: PluginVisibilityOverrides,
): PluginSidebarTreeItem[] {
  const items = getPluginSidebarItems(group, userRoles, featureFlags, visibilityOverrides);
  const itemMap = new Map<string, PluginSidebarTreeItem>();
  const roots: PluginSidebarTreeItem[] = [];

  for (const item of items) {
    itemMap.set(item.key, {
      ...item,
      children: [],
    });
  }

  for (const item of items) {
    const node = itemMap.get(item.key);
    if (!node) {
      continue;
    }

    if (item.parentKey) {
      const parent = itemMap.get(item.parentKey);
      if (parent) {
        parent.children.push(node);
        continue;
      }
    }

    roots.push(node);
  }

  return roots;
}

/**
 * Returns all registered plugin definitions.
 * Useful for listing installed plugins in the Plugins admin page.
 */
export function getPlugins(
  userRoles?: string[],
  tokenClaims?: Record<string, unknown> | null,
): PluginDefinition[] {
  return registeredPlugins.filter((plugin) => isPluginAccessible(plugin, userRoles, tokenClaims));
}

/**
 * Returns all build-time hook contributions, optionally filtered by target.
 * `tokenClaims` (full decoded JWT payload) enables `access.claims`-gated
 * plugins' hooks — fail-closed when omitted (see pluginClaimMatches).
 */
export function getPluginHooks(
  target?: string,
  userRoles?: string[],
  tokenClaims?: Record<string, unknown> | null,
): PluginHookContribution[] {
  const hooks = registeredPlugins.flatMap((plugin) => (plugin.hooks ?? []).filter((hook) => {
    if (hook.requiredRole) {
      if (!rolesMatch([hook.requiredRole], userRoles)) return false;
      const requiredClaims = plugin.access?.claims;
      return !requiredClaims || Object.keys(requiredClaims).length === 0
        || pluginClaimMatches(plugin.id, requiredClaims, tokenClaims);
    }
    return isPluginAccessible(plugin, userRoles, tokenClaims);
  }));
  if (!target) return hooks;
  return hooks.filter((hook) => hook.target === target);
}

/**
 * Returns all hooks for a given execution scope, optionally filtered by target.
 */
export function getPluginHooksByScope(
  scope: PluginHookContribution['scope'],
  target?: string,
  userRoles?: string[],
): PluginHookContribution[] {
  return getPluginHooks(target, userRoles).filter((hook) => hook.scope === scope);
}

/**
 * Returns all declared plugin capabilities for discovery and admin tooling.
 */
export function getPluginCapabilities(userRoles?: string[]): Array<PluginCapabilityDescriptor & { pluginId: string }> {
  return getPlugins(userRoles).flatMap((plugin) =>
    (plugin.capabilities ?? []).map((capability) => ({
      ...capability,
      pluginId: plugin.id,
    }))
  );
}

export function getPluginApiMetadata(userRoles?: string[]): Array<PluginApiMetadata & { pluginId: string; pluginName: string }> {
  return getPlugins(userRoles)
    .filter((plugin) => Boolean(plugin.apiMetadata))
    .map((plugin) => ({
      ...(plugin.apiMetadata as PluginApiMetadata),
      pluginId: plugin.id,
      pluginName: plugin.name,
    }));
}

export function getPluginApiRoutes(userRoles?: string[]): Array<PluginApiRouteMetadata & { pluginId: string; pluginName: string; basePath: string; tag: string }> {
  return getPluginApiMetadata(userRoles).flatMap((metadata) =>
    (metadata.routes ?? []).map((route) => ({
      ...route,
      pluginId: metadata.pluginId,
      pluginName: metadata.pluginName,
      basePath: metadata.basePath ?? `/api/plugin/${metadata.pluginId}`,
      tag: metadata.tag ?? 'Plugins',
    }))
  );
}

/**
 * Returns admin settings sections contributed by plugins for one core admin
 * page, filtered by plugin access, the section `requiredRole`, and sorted by
 * order. `page` defaults to `'connections'` (the original behaviour).
 */
export function getPluginAdminSections(
  page: PluginAdminSectionPage = 'connections',
  userRoles?: string[],
): PluginAdminSection[] {
  return registeredPlugins
    .filter((plugin) => isPluginAccessible(plugin, userRoles))
    .flatMap((plugin) => plugin.adminSections ?? [])
    .filter((section) => (section.page ?? 'connections') === page)
    .filter((section) => !section.requiredRole || Boolean(userRoles?.includes(section.requiredRole)))
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

/**
 * Backwards-compatible alias for the `/admin/connections` page.
 * @deprecated Use `getPluginAdminSections('connections', userRoles)`.
 */
export function getPluginAdminConnectionSections(userRoles?: string[]): PluginAdminSection[] {
  return getPluginAdminSections('connections', userRoles);
}

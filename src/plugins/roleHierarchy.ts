/**
 * Platform role hierarchy (pure — importable by Node tests and the plugin
 * loader without pulling React contexts).
 *
 * Mirrors `src/hooks/usePermissions.tsx` `hasRole`: a `requiredRole` is a
 * MINIMUM tier, not an exact match —
 *   'user'        ← user, staff, admin, super-admin
 *   'admin'       ← admin, super-admin
 *   'super-admin' ← super-admin only
 * Any other role (e.g. 'support') is an exact membership match.
 *
 * Keep the two implementations in sync; the wiring test
 * (tests/pluginRouteRoleGating.test.mjs) asserts the mirror relationship.
 */

export type AppRole = 'user' | 'admin' | 'super-admin' | (string & {});

export function hasRoleOrAbove(requiredRole: string, userRoles: string[] | undefined): boolean {
  const roles = userRoles ?? [];
  switch (requiredRole) {
    case 'super-admin':
      return roles.includes('super-admin');
    case 'admin':
      return roles.includes('admin') || roles.includes('super-admin');
    case 'user':
      return (
        roles.includes('user') ||
        roles.includes('staff') ||
        roles.includes('admin') ||
        roles.includes('super-admin')
      );
    default:
      return roles.includes(requiredRole);
  }
}

/**
 * Static wiring contract for the per-route plugin role gating
 * (2026-12-22 onboarding/organization UX fixes, issue 4).
 *
 * The plugin-level `access.anyRole` baseline must NOT blanket-hide routes
 * that declare their own `requiredRole`: PluraDash declares
 * `anyRole: ['support', 'super-admin']` (CI-44, strictest-route heuristic)
 * while `/admin/organization` is `requiredRole: 'user'` — the old blanket
 * gate removed the route from the SPA for plain users, so the core
 * workspace-switcher "Organisation" link 404'd. Node tests cannot import
 * loader.ts (its import graph pulls plugin .tsx via registry.ts, which the
 * Node runner cannot parse), so these are source-level contracts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasRoleOrAbove } from '../src/plugins/roleHierarchy.ts';

const ROOT = join(import.meta.dirname, '..');
const readSource = (path) => readFile(join(ROOT, path), 'utf8');

test('getPluginRoutes gates per-route: declared requiredRole wins, baseline is fallback only', async () => {
  const source = await readSource('src/plugins/loader.ts');
  // The blanket plugin filter must be gone from the route pipeline — scope
  // the check to the getPluginRoutes function BODY (isPluginAccessible's own
  // definition lives later in the file and stays for listing surfaces).
  const fnBody = source.match(/export function getPluginRoutes\([\s\S]*?\r?\n\}\r?\n/)?.[0] ?? '';
  assert.ok(fnBody, 'getPluginRoutes body must be parseable');
  assert.ok(
    !fnBody.includes('isPluginAccessible'),
    'getPluginRoutes must not filter routes by the plugin-level isPluginAccessible blanket gate',
  );
  // Per-route resolution: declared role wins, baseline (or override) fallback.
  assert.match(source, /function resolveContributionRoles\(/);
  assert.match(source, /resolveContributionRoles\(route\.requiredRole, resolveBaseline\(plugin, visibilityOverrides\)\)/);
  // Claim matching stays plugin-declared (never relaxed).
  assert.match(source, /pluginClaimMatches\(plugin\.id, requiredClaims/);
});

test('getPluginSidebarItems applies the same per-item role resolution', async () => {
  const source = await readSource('src/plugins/loader.ts');
  assert.match(source, /resolveContributionRoles\(item\.requiredRole, resolveBaseline\(plugin, visibilityOverrides\)\)/);
});

test('the org route stays user-declared in the plugin (the fix relies on it)', async () => {
  const source = await readSource('plugins/pluradash/src/index.tsx');
  const routeMatch = source.match(/\{\s*path: '\/admin\/organization',[\s\S]*?requiredRole: 'user'/);
  assert.ok(routeMatch, "/admin/organization must keep requiredRole 'user'");
  // The plugin baseline is deliberately strict (CI-44) — the per-route
  // override is what makes the org page reachable for plain users.
  assert.match(source, /anyRole: \['support', 'super-admin'\]/);
});

test('isPluginAccessible remains for plugin-listing surfaces (unchanged contract)', async () => {
  const source = await readSource('src/plugins/loader.ts');
  assert.match(source, /export function isPluginAccessible\(/);
});

test('requiredRole is a MINIMUM TIER — super-admin satisfies a user-level route (regression)', async () => {
  // 2026-12-22 regression: exact any-of matching locked super-admins out of
  // /admin/organization (requiredRole 'user'). The hierarchy must mirror
  // src/hooks/usePermissions.tsx hasRole.
  assert.equal(hasRoleOrAbove('user', ['super-admin']), true);
  assert.equal(hasRoleOrAbove('user', ['admin']), true);
  assert.equal(hasRoleOrAbove('user', ['staff']), true);
  assert.equal(hasRoleOrAbove('user', ['user']), true);
  assert.equal(hasRoleOrAbove('admin', ['super-admin']), true);
  assert.equal(hasRoleOrAbove('admin', ['user']), false);
  assert.equal(hasRoleOrAbove('super-admin', ['admin']), false);
  assert.equal(hasRoleOrAbove('support', ['support']), true);
  assert.equal(hasRoleOrAbove('support', ['super-admin']), false);
  assert.equal(hasRoleOrAbove('user', []), false);
  assert.equal(hasRoleOrAbove('user', undefined), false);
});

test('loader resolves contributions through the shared roleHierarchy module', async () => {
  const source = await readSource('src/plugins/loader.ts');
  assert.match(source, /import \{ hasRoleOrAbove \} from '\.\/roleHierarchy';/);
  assert.match(source, /hasRoleOrAbove\(role, userRoles\)/);
  // The mirror must stay in sync with the ProtectedRoute semantics.
  const permissions = await readSource('src/hooks/usePermissions.tsx');
  assert.match(permissions, /case 'user':\s*\n\s*return isUser;/);
  assert.match(permissions, /case 'admin':\s*\n\s*return isAdmin;/);
  assert.match(permissions, /case 'super-admin':\s*\n\s*return isSuperAdmin;/);
});

/**
 * Static contract tests for Sub-Tenancy Rework 2 (Chunk 1.7,
 * specs/plans/sub-tenancy-rework-2-sso-identity.md).
 *
 * Checkable-without-live-DB contracts: hook audience strip placement, pair
 * switching, guard-trigger rework, link levels + fixed-mode constraint, the
 * cross-tenant card RPC, the plugin visibility override chain, and the
 * CI-33/34 claim-separation statics. The live-DB RLS matrix / claim fixtures
 * are listed in the plan §5.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const ROOT = join(import.meta.dirname, '..');
const MIGRATIONS = join(ROOT, 'migrations');

const AUD_MIGRATION = '202612160002_sub_tenant_sso_audiences.sql';
const LEVELS_MIGRATION = '202612160003_registration_link_levels_and_plugin_visibility.sql';

const readMigration = (name) => readFile(join(MIGRATIONS, name), 'utf8');
const readFileAt = (path) => readFile(join(ROOT, path), 'utf8');

test('chunk 1.7 migrations are registered above the repair-RPC tail', () => {
  const audIndex = MIGRATION_ORDER_CORE.indexOf(AUD_MIGRATION);
  const levelsIndex = MIGRATION_ORDER_CORE.indexOf(LEVELS_MIGRATION);
  assert.ok(audIndex > 0, 'audience migration must be registered');
  assert.ok(levelsIndex > 0, 'levels migration must be registered');
  assert.ok(levelsIndex > audIndex, 'levels migration runs after the audience migration');
  assert.equal(MIGRATION_ORDER_CORE[MIGRATION_ORDER_CORE.length - 1],
    '202610120001_repair_catalogue_product_aggregate_rpcs.sql',
    'repair-RPC tail must stay last');
});

test('CI-42: hook strips specy-console for sub-tenant scope AFTER both resolution paths', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  const stripIndex = sql.indexOf("a <> 'specy-console'::text");
  const intentIndex = sql.indexOf('v_intent_audiences IS NOT NULL');
  assert.ok(stripIndex > 0, 'the strip must exist');
  assert.ok(intentIndex > stripIndex * 0 && stripIndex > intentIndex,
    'the strip must be applied AFTER the pinned-intent intersection');
  assert.ok(stripIndex > sql.indexOf('v_grant_live'), 'the strip must be applied after resolution');
});

test('CI-27: hook no longer grants specy-console unconditionally for sub-tenant mints', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  // The strip references the resolved membership scope.
  assert.match(sql, /v_active_member\.sub_tenant_id IS NOT NULL/);
  // And the supersedes chain is intact (hotfix remains in the order above it).
  assert.ok(MIGRATION_ORDER_CORE.indexOf('202612060001_custom_access_token_hook_v2_hotfix.sql') > 0);
  assert.ok(MIGRATION_ORDER_CORE.indexOf(AUD_MIGRATION) >
    MIGRATION_ORDER_CORE.indexOf('202612060001_custom_access_token_hook_v2_hotfix.sql'));
});

test('CI-38: pair guard validates (active_tenant_id, active_sub_tenant_id) together', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  assert.match(sql, /active_sub_tenant_id uuid null/);
  assert.match(sql, /sub_tenant_id is not distinct from new\.active_sub_tenant_id/);
  assert.match(sql, /active_sub_tenant_id requires an active_tenant_id/);
  // The old tenant-only trigger is replaced.
  assert.match(sql, /drop trigger if exists trg_user_profile_active_tenant_guard/);
  assert.match(sql, /create trigger trg_user_profile_active_membership_guard/);
});

test('CI-38: switch_active_membership switches the pair atomically; root resets sub-tenant', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  assert.match(sql, /create or replace function public\.switch_active_membership\(/);
  assert.match(sql, /active_tenant_id = p_tenant_id,\s*\n\s*active_sub_tenant_id = p_sub_tenant_id/);
  assert.match(sql, /tu\.sub_tenant_id is not distinct from p_sub_tenant_id/);
});

test('switch_active_tenant survives as a thin wrapper (no signature breakage)', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  assert.match(sql, /create or replace function public\.switch_active_tenant\(p_tenant_id uuid\)/);
  assert.match(sql, /select public\.switch_active_membership\(p_tenant_id, NULL::uuid\)/);
  assert.match(sql, /grant execute on function public\.switch_active_tenant\(uuid\) to authenticated/);
});

test('removal hygiene clears stale active_sub_tenant_id too', async () => {
  const sql = await readMigration(AUD_MIGRATION);
  assert.match(sql, /active_sub_tenant_id = v_sub_tenant/);
});

test('CI-43: fixed-mode registration links are always benutzer', async () => {
  const sql = await readMigration(LEVELS_MIGRATION);
  assert.match(sql, /add column if not exists member_level text not null default 'benutzer'/);
  assert.match(sql, /check \(sub_tenant_id is null or member_level = 'benutzer'\)/);
  assert.match(sql, /check \(member_level in \('benutzer', 'team'\)\)/);
});

test('CI-40: list_my_sub_tenant_memberships is SECURITY DEFINER and cross-tenant', async () => {
  const sql = await readMigration(LEVELS_MIGRATION);
  assert.match(sql, /create or replace function public\.list_my_sub_tenant_memberships\(\)/);
  assert.match(sql, /security definer/);
  assert.match(sql, /grant execute on function public\.list_my_sub_tenant_memberships\(\) to authenticated/);
  assert.match(sql, /revoke execute on function public\.list_my_sub_tenant_memberships\(\) from anon, public/);
});

test('D43: plugins.required_roles column with element validation', async () => {
  const sql = await readMigration(LEVELS_MIGRATION);
  assert.match(sql, /add column if not exists required_roles text\[\] null/);
  assert.match(sql, /plugins_required_roles_check/);
});

test('CI-45: visibility PATCH is super-admin-only and writes only required_roles', async () => {
  const src = await readFileAt('api/routes/plugins.ts');
  assert.match(src, /plugins\.patch\('\/:slug\/visibility'/);
  assert.match(src, /requireAnyJwtRole\(c, \['super-admin'\]\)/);
  assert.match(src, /update\(\{ required_roles: normalized\.roles \?\? null \}\)/);
});

test('CI-33: platform-feature guards (requireAppRole/requireAnyJwtRole) read user_roles only', async () => {
  const auth = await readFileAt('api/lib/auth.ts');
  // hasAnyJwtRole (the platform-role gate primitive) must consult user_roles only.
  assert.match(auth, /function hasAnyJwtRole\(userRoles: string\[\], requiredRoles: string\[\]\)/);
  const hasAnyBody = auth.slice(auth.indexOf('function hasAnyJwtRole'), auth.indexOf('export async function verifyAuthSession'));
  assert.match(hasAnyBody, /normalizedRoles/);
  assert.doesNotMatch(hasAnyBody, /tenantRoles/);
  // requireAppRole must gate on hasRequiredRole(auth.roles, …) — never on tenantRoles.
  assert.match(auth, /hasRequiredRole\(auth\.roles, requiredRole\)/);
  assert.match(auth, /hasAnyJwtRole\(auth\.roles, requiredRoles\)/);
  // requireTenantRole MAY use tenantRoles (workspace management) but the
  // platform-role guards above must not.
  const requireAnyBody = auth.slice(auth.indexOf('export async function requireAnyJwtRole'), auth.indexOf('export async function requireAuthSession'));
  assert.doesNotMatch(requireAnyBody, /tenantRoles/);
});

test('isSubTenantScopedSession keys on the sub_tenant_id claim (legacy tolerance)', async () => {
  const auth = await readFileAt('api/lib/auth.ts');
  assert.match(auth, /export function isSubTenantScopedSession/);
  assert.match(auth, /session\.subTenantId !== null/);
});

test('CI-31: the SPA guard keys on the claim pair, never the account', async () => {
  const app = await readFileAt('src/App.tsx');
  assert.match(app, /isSubTenantScopedScope\(scope\)/);
  assert.match(app, /readSessionScope\(\)/);
});

test('CI-41: onboarding plumbing routes carry no specy-console audience requirement', async () => {
  const selfWorkspaces = await readFileAt('api/routes/selfWorkspaces.ts');
  assert.doesNotMatch(selfWorkspaces, /requireAudience/);
  assert.doesNotMatch(selfWorkspaces, /specy-console/);
  assert.match(selfWorkspaces, /list_my_sub_tenant_memberships/);
});

test('D39/D40: switcher lists root memberships only; sub-tenant surfaces live on /onboarding', async () => {
  const tenantService = await readFileAt('src/services/tenantService.ts');
  assert.match(tenantService, /rootMemberships = membershipRows\.filter\(\(membership\) => !membership\.sub_tenant_id\)/);
  const sidebar = await readFileAt('src/components/layout/AppSidebar.tsx');
  assert.match(sidebar, /Externe Zug\u00e4nge/);
});

test('D34: the onboarding overview surfaces sub-tenant cards + independent creation', async () => {
  const onboarding = await readFileAt('src/pages/Onboarding.tsx');
  assert.match(onboarding, /subTenantMemberships/);
  assert.match(onboarding, /switchActiveMembership/);
  assert.match(onboarding, /createSelfWorkspace/);
});

test('visibility override REPLACES anyRole when non-null; claims matching untouched', async () => {
  const loader = await readFileAt('src/plugins/loader.ts');
  assert.match(loader, /PluginVisibilityOverrides/);
  assert.match(loader, /override !== undefined && override !== null\s*\n\s*\? override/);
  assert.match(loader, /pluginClaimMatches/);
});

test('CI-44: PluraDash baseline narrowed to the strictest route requirement', async () => {
  const index = await readFileAt('plugins/pluradash/src/index.tsx');
  assert.match(index, /anyRole: \['support', 'super-admin'\]/);
  assert.doesNotMatch(index, /anyRole: \['user', 'staff', 'admin', 'support', 'super-admin'\]/);
});

test('registration acceptance idempotency uses real membership columns and complete link metadata', async () => {
  // Cross-file wiring contract: PostgREST lookups must not select the
  // nonexistent tenant_users.id column or silently ignore lookup failures.
  const route = await readFileAt('api/routes/tenantRegistration.ts');
  assert.match(route, /\.select\(LINK_METADATA_COLUMNS\)/);
  assert.match(route, /scopedError/);
  assert.match(route, /existingSubError/);
  assert.match(route, /state\.reason !== 'exhausted'/);
  assert.doesNotMatch(route, /from\('tenant_users'\)\s*\.select\('id, tenant_id, sub_tenant_id, tenant_roles, status'\)/);
  const validMembershipSelects = [...route.matchAll(/from\('tenant_users'\)\s*\.select\('tenant_id, sub_tenant_id, tenant_roles, status'\)/g)];
  assert.ok(validMembershipSelects.length >= 2);
});

/**
 * Static contract tests for the RBAC Rework (specs/plans/rbac-rework.md).
 *
 * These verify the migration/registry/hook/guard contracts that are
 * checkable without a live database. The full RLS policy matrix, claim
 * fixtures and patch_object conformance suites require a live Postgres and
 * are listed in the plan §8.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const ROOT = join(import.meta.dirname, '..');
const MIGRATIONS = join(ROOT, 'migrations');

const RBAC_MIGRATIONS = [
  '202612010001_tenant_scope_foundation.sql',
  '202612010002_custom_access_token_hook_v2.sql',
  '202612010003_aud_helpers.sql',
  '202612010004_objects_tenancy_upgrade.sql',
  '202612010005_patch_object_rpc.sql',
  '202612010006_tenant_support_grants.sql',
  '202612010007_rls_hard_tenancy_cutover.sql',
  '202612010008_frontend_publish_tokens.sql',
];

const readMigration = (name) => readFile(join(MIGRATIONS, name), 'utf8');

const CONSOLE_PUBLISHED_SCOPE_FIX = '202612070001_console_published_scope_fix.sql';

test('console published-scope fix: authenticated selects are membership-scoped (owner decision 2026-12-07)', async () => {
  // The fix must be registered after the cutover + publish-token migrations
  // and before the enforced-last RPC repair entry.
  const fixIndex = MIGRATION_ORDER_CORE.indexOf(CONSOLE_PUBLISHED_SCOPE_FIX);
  assert.ok(fixIndex > MIGRATION_ORDER_CORE.indexOf('202612010008_frontend_publish_tokens.sql'),
    'fix must run after the publish-token migration');
  assert.ok(fixIndex < MIGRATION_ORDER_CORE.length - 1,
    'the RPC repair migration stays last');

  const sql = await readMigration(CONSOLE_PUBLISHED_SCOPE_FIX);

  // Isolate each policy block (bounded by the next policy/comment statement)
  // so the assertions cannot leak across policies.
  const policySection = (policy) => {
    const start = sql.indexOf(`create policy "${policy}"`);
    const rest = sql.slice(start);
    const end = rest.search(/\n(drop policy|create policy|comment on policy)/);
    return rest.slice(0, end);
  };

  // pages/forms: tenant-owned rows are membership-only — no blanket published
  // arm for authenticated callers. The only non-membership arm left is the
  // system-owned platform surface, still carrying the token closure.
  for (const policy of ['authenticated_select_pages', 'authenticated_select_forms']) {
    const section = policySection(policy);
    assert.ok(/can_access_owned_row\(tenant_id, owner_user_id\)/.test(section),
      `${policy}: membership arm required`);
    assert.ok(/or \([\s\S]*?owner_user_id is null[\s\S]*?status = 'published'[\s\S]*?not api_token_required[\s\S]*?\)/.test(section),
      `${policy}: published arm must be restricted to system-owned rows with the token closure`);
    // The published arm must NOT apply to tenant-owned rows.
    const orArm = section.match(/or \([\s\S]*?\)\n  \);/)[0];
    assert.ok(!orArm.includes('owner_user_id is not null'),
      `${policy}: system-owned restriction must not be negated`);
  }

  // llm_specs: the published+public arm survives ONLY for global
  // (tenant-unassigned) specs — CI-7 — tenant-owned specs are members-only.
  const specSection = policySection('authenticated_select_llm_specs');
  assert.ok(/can_access_owned_row\(tenant_id, created_by\)/.test(specSection),
    'llm_specs: membership arm required');
  assert.ok(/tenant_id is null[\s\S]*?status = 'published'[\s\S]*?is_public = true/.test(specSection),
    'llm_specs: global-spec read arm restricted to tenant-unassigned rows (CI-7)');

  // The anon-key public delivery contract must not be touched by this fix.
  assert.ok(!sql.includes('anon_select_'), 'anon published policies must stay byte-identical');
});

test('rbac rework migrations are registered in MIGRATION_ORDER_CORE', () => {
  for (const name of RBAC_MIGRATIONS) {
    assert.ok(MIGRATION_ORDER_CORE.includes(name), `${name} missing from MIGRATION_ORDER_CORE`);
  }
});

test('rbac rework migrations run above the repair-RPC tail (K6)', () => {
  const tail = '202610120001_repair_catalogue_product_aggregate_rpcs.sql';
  const tailIndex = MIGRATION_ORDER_CORE.indexOf(tail);
  for (const name of RBAC_MIGRATIONS) {
    const index = MIGRATION_ORDER_CORE.indexOf(name);
    assert.ok(index < tailIndex, `${name} must be registered before the ${tail} tail`);
  }
});

test('phase A ordering: foundation < hook v2 < aud helpers', () => {
  const [a, b, c] = RBAC_MIGRATIONS.map((name) => MIGRATION_ORDER_CORE.indexOf(name));
  assert.ok(a < b && b < c, 'foundation must precede hook v2, which must precede the aud helpers');
});

test('tenant scope foundation: no root backfill row, staff wildcard is NULL', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[0]);
  assert.ok(sql.includes('create table if not exists public.sub_tenants'));
  assert.ok(sql.includes('active_tenant_id'));
  assert.ok(!/insert into public\.sub_tenants/i.test(sql), 'sub_tenants must start empty (no root backfill)');
  assert.ok(sql.includes('enforce_active_tenant_membership'), 'guard trigger must exist');
  assert.ok(sql.includes('current_sub_tenant_id'), 'claim-reading helper must exist');
});

test('hook v2 preserves the plugin-claim merge and fail-closed degradation', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[1]);
  assert.ok(sql.includes('plugin_claims'), 'plugin-claim registry merge must be preserved');
  assert.ok(sql.includes('octet_length'), 'byte budgets must be preserved');
  assert.ok(sql.includes('degraded to pass-through'), 'availability-first degradation must be preserved');
  assert.ok(sql.includes('token_audiences'), 'audience entitlement claim must be minted');
  assert.ok(sql.includes("jsonb_set(event, '{claims,user_roles}'"), 'core user_roles emission must be preserved');
  // CI-6: no active membership → no tenant claims
  assert.ok(sql.includes("- 'tenant_id'"), 'legacy tenant claims must be dropped for membership-less users');
  // PAT pinning consumption
  assert.ok(sql.includes('api_token_mint_intents'), 'mint-intent consumption must exist');
  assert.ok(sql.includes('DELETE FROM public.api_token_mint_intents'), 'consumption must be DELETE .. RETURNING (race-free)');
  // Support-grant expiry check
  assert.ok(sql.includes('support_grant'), 'support-grant expiry check must exist');
});

test('aud helpers: audiences are claim readers; mint intents are service-key only', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[2]);
  assert.ok(sql.includes('function public.token_audiences()'));
  assert.ok(sql.includes('function public.has_audience('));
  assert.ok(sql.includes('enable row level security') && sql.includes('api_token_mint_intents'));
  // No RLS policies on the intents table → only the service key can touch it.
  assert.ok(!/create policy[^;]*api_token_mint_intents/i.test(sql), 'mint intents must have no authenticated-visible policies');
  assert.ok(sql.includes('pinned_tenant_id') && sql.includes('allowed_aud'), 'PAT pin columns must be added');
});

test('objects tenancy upgrade is an ALTER series and keeps the anon published contract', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[3]);
  assert.ok(!/create table public\.objects\b/i.test(sql), 'K4: objects must never be re-created, only altered');
  assert.ok(sql.includes('add column if not exists sub_tenant_id'));
  assert.ok(sql.includes('add column if not exists version'));
  assert.ok(sql.includes('add column if not exists realtime_enabled'));
  assert.ok(sql.includes('anon_select_objects'), 'anon published policy must be re-asserted');
  assert.ok(sql.includes('is_tenant_root_member'), 'staff-tier select must be root-scope only');
  assert.ok(sql.includes('bump_objects_version'), 'version bump trigger must exist');
});

test('patch_object: no dynamic SQL, segment-boundary matching, dual move/copy validation', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[4]);
  assert.ok(!/execute\s+(format|dynamic|v_sql)/i.test(sql), 'patch_object helpers must not use dynamic SQL');
  assert.ok(sql.includes("like p || '/%'"), 'segment-boundary matching must be prefix-based');
  assert.ok(sql.includes("_pointer_authorized"), 'write-path authorization helper must exist');
  assert.ok(sql.includes('read_paths'), 'read-path projection must exist');
  assert.ok(sql.includes('source_product_id'), 'system-projected rows must be refused');
  assert.ok(sql.includes('current_version='), 'optimistic lock must report current_version in errdetail');
  assert.ok(sql.includes('project_object_data'), 'shared read projection helper must exist');
});

test('support grants: expiry enforced inside helpers, revoke flips membership', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[5]);
  assert.ok(sql.includes('tenant_support_grants'));
  assert.ok(sql.includes('expires_at > now()'));
  // The admin helpers must enforce grant liveness (escalation path closure).
  assert.ok(sql.includes('function public.is_tenant_admin('));
  assert.ok(sql.includes('function public.can_administer_user_in_tenant('));
  assert.ok(sql.includes('tenant_support_grant_revoke_membership'), 'revocation trigger must exist');
  // Self-grant must NOT be reachable via authenticated RPCs.
  assert.ok(sql.includes('revoke execute on function public.has_active_support_grant'), 'consistency guard must be service-key only');
  assert.ok(!/create (or replace )?function public\.(create|request)_support_grant/i.test(sql), 'no self-grant RPC may exist');
});

test('hard tenancy cutover strips implicit platform reach but preserves support + system surfaces', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[6]);
  // can_access_owned_row: NULL owner (system rows) grants nothing via the helper.
  assert.ok(/function public\.can_access_owned_row[\s\S]*?row_owner_user_id is null then false/.test(sql),
    'can_access_owned_row must not grant implicit reach for system-owned rows');
  assert.ok(/function public\.can_insert_owned_row[\s\S]*?is_tenant_member/.test(sql),
    'can_insert_owned_row must flow through membership only');
  // Webhook policies: super-admin arm stripped, support arm preserved verbatim.
  const webhookSection = sql.slice(sql.indexOf('Webhook subscription policies'));
  assert.ok(webhookSection.includes('public.is_support()'), 'D10: support arm preserved verbatim');
  assert.ok(!webhookSection.includes('is_super_admin()'), 'CI-1: super-admin arm stripped from webhook policies');
  assert.ok(webhookSection.includes('is_tenant_member'), 'D12: tenant-member path added');
  // Publish-token closure on anon + cross-tenant published branches.
  assert.ok(sql.includes('not api_token_required'), 'publish-token closure must be part of the RLS narrowing');
  // api_token_required columns arrive here (the narrowing depends on them).
  assert.ok(sql.includes('add column if not exists api_token_required'));
});

test('publish tokens: opt-in table with surface constraint and tenant-admin RLS', async () => {
  const sql = await readMigration(RBAC_MIGRATIONS[7]);
  assert.ok(sql.includes('frontend_publish_tokens'));
  assert.ok(sql.includes("array['pages'::text, 'objects'::text, 'forms'::text]"));
  assert.ok(sql.includes('is_tenant_admin(tenant_id)'), 'tenant admin manages');
  assert.ok(sql.includes('is_tenant_member(tenant_id)'), 'members read metadata');
});

test('authz hooks implement the boundary rule (plugins never gate core surfaces)', async () => {
  const source = await readFile(join(ROOT, 'api', 'lib', 'authzHooks.ts'), 'utf8');
  assert.ok(source.includes("startsWith('plugin:')"), 'plugin surfaces must be plugin:-namespaced');
  assert.ok(source.includes('boundary rule'), 'the boundary rule must be documented and enforced');
  assert.ok(source.includes('authz.session.enrich') && source.includes('authz.access.decide'),
    'both hook targets must be dispatched');
  assert.ok(source.includes("hook.target === target"), 'dispatch must filter by target via the generated registry');
});

test('publish-token gate: parsing and pure scope checks (CI-9)', async () => {
  const { parsePublishToken, publishTokenGrants } = await import('../api/lib/publishToken.ts');
  assert.equal(parsePublishToken('Bearer spc_test'), null, 'PATs must never satisfy the publish gate');
  assert.equal(parsePublishToken('Bearer fpt_abc'), 'fpt_abc');
  assert.equal(parsePublishToken('fpt_abc'), null, 'bare values without the Bearer scheme are rejected');
  assert.equal(parsePublishToken(undefined), null);

  const row = {
    tenant_id: 't1',
    surfaces: ['objects'],
    resource_ids: null,
    revoked_at: null,
    expires_at: null,
  };
  assert.equal(publishTokenGrants(row, { tenantId: 't1', surface: 'objects' }), true);
  assert.equal(publishTokenGrants(row, { tenantId: 't2', surface: 'objects' }), false, 'foreign tenant rejected');
  assert.equal(publishTokenGrants(row, { tenantId: 't1', surface: 'forms' }), false, 'surface mismatch rejected');
  assert.equal(
    publishTokenGrants({ ...row, resource_ids: ['r1'] }, { tenantId: 't1', surface: 'objects', resourceId: 'r2' }),
    false,
    'resource-scoped tokens reject other resources',
  );
  assert.equal(
    publishTokenGrants({ ...row, resource_ids: ['r1'] }, { tenantId: 't1', surface: 'objects', resourceId: 'r1' }),
    true,
  );
  assert.equal(publishTokenGrants({ ...row, revoked_at: '2020-01-01' }, { tenantId: 't1', surface: 'objects' }), false);
  assert.equal(
    publishTokenGrants({ ...row, expires_at: '2000-01-01' }, { tenantId: 't1', surface: 'objects' }),
    false,
    'expired tokens rejected',
  );
});

test('publish-token gate is centralized and inert when the flag is off (CI-9)', async () => {
  const source = await readFile(join(ROOT, 'api', 'lib', 'publishTokenGate.ts'), 'utf8');
  assert.ok(source.includes('enforcePublishTokenGate'), 'shared gate helper must exist');
  assert.ok(source.includes('if (!resource.apiTokenRequired)'), 'flag-off must short-circuit (no behavior change)');
  assert.ok(source.includes('hashApiToken'), 'SHA-256 lookup pattern (same as PATs)');
  // objectVisibility stays a pure module (no runtime imports) — the anonymous
  // readability contract is used by both the MCP layer and the public routes.
  const visibility = await readFile(join(ROOT, 'api', 'lib', 'objectVisibility.ts'), 'utf8');
  assert.ok(!/^import /m.test(visibility), 'objectVisibility must stay import-free (tested directly)');
});

test('hook v2 hotfix re-issues the body with parenthesized claims extraction', async () => {
  const name = '202612060001_custom_access_token_hook_v2_hotfix.sql';
  const hotfixIndex = MIGRATION_ORDER_CORE.indexOf(name);
  assert.ok(hotfixIndex !== -1, `${name} missing from MIGRATION_ORDER_CORE`);
  // Must run after the broken v2 hook (supersedes its body) and after the
  // aud-helpers migration (the body references api_token_mint_intents), and
  // above the repair-RPC tail (K6).
  const v2Index = MIGRATION_ORDER_CORE.indexOf('202612010002_custom_access_token_hook_v2.sql');
  const audIndex = MIGRATION_ORDER_CORE.indexOf('202612010003_aud_helpers.sql');
  const tailIndex = MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql');
  assert.ok(hotfixIndex > v2Index && hotfixIndex > audIndex, 'hotfix must follow the v2 hook and aud helpers');
  assert.ok(hotfixIndex < tailIndex, 'hotfix must stay above the repair-RPC tail');

  const sql = await readMigration(name);
  // The corrected forms: the `->` extraction is parenthesized so the `-`
  // deletions apply to the claims jsonb (binary `-` binds tighter than `->`).
  assert.ok(
    sql.includes("jsonb_set(event, '{claims}', (event -> 'claims') - 'sub_tenant_id', true)"),
    'staff/root strip must be parenthesized',
  );
  assert.ok(
    sql.includes("jsonb_set(event, '{claims}', (event -> 'claims') - 'tenant_id' - 'sub_tenant_id' - 'tenant_roles' - 'is_tenant_admin', true)"),
    'CI-6 legacy-claim strip must be parenthesized',
  );
  // No executable statement may retain the broken pattern (comments excluded).
  const code = sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, '').trim())
    .filter(Boolean)
    .join('\n');
  assert.ok(!/->\s*'claims'\s*-/.test(code), 'un-parenthesized `event -> claims - key` must not appear in executable code');
  // The hook emission contract is preserved: whenever tenant claims are
  // emitted, tenant_roles and is_tenant_admin are always written (even as
  // [] / false) — the degradation symptom this hotfix fixes.
  assert.ok(sql.includes("'{claims,tenant_roles}'"), 'tenant_roles emission must be present');
  assert.ok(sql.includes("'{claims,is_tenant_admin}'"), 'is_tenant_admin emission must be present');
  assert.ok(sql.includes('grant execute on function public.custom_access_token_hook to supabase_auth_admin'), 'grants re-applied');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// ── Migration contracts (substrate, 202612080003) ───────────────────────────

test('entry grants migration is registered after the tenant-role definitions', () => {
  const substrateIdx = MIGRATION_ORDER_CORE.indexOf('202612080003_entry_access_grants.sql');
  const enforcementIdx = MIGRATION_ORDER_CORE.indexOf('202612080004_entry_grant_object_enforcement.sql');
  const linksIdx = MIGRATION_ORDER_CORE.indexOf('202612080002_tenant_registration_links.sql');
  const repairIdx = MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql');
  assert.ok(substrateIdx > linksIdx && enforcementIdx > substrateIdx && enforcementIdx < repairIdx);
});

test('entry grants table: manage is never cross-tenant, policy binding is object-only', async () => {
  const sql = await read('migrations/202612080003_entry_access_grants.sql');
  assert.match(sql, /permission <> 'manage' or grantee_tenant_id is null or grantee_tenant_id = tenant_id/);
  assert.match(sql, /object_policy_id is null or entry_type = 'object'/);
  assert.match(sql, /grantee_kind = 'tenant' and grantee_tenant_id is not null/);
});

test('CI-18: grants on system-projected objects are refused by trigger', async () => {
  const sql = await read('migrations/202612080003_entry_access_grants.sql');
  assert.match(sql, /o\.source_product_id is not null/);
  assert.match(sql, /system-projected/);
});

test('D19: policy binding is trigger-verified against the owning tenant (never by role name)', async () => {
  const sql = await read('migrations/202612080003_entry_access_grants.sql');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.validate_entry_access_grant_policy'),
    sql.indexOf('drop trigger if exists trg_validate_entry_access_grant_policy'),
  );
  assert.match(fn, /orp\.tenant_id = new\.tenant_id/);
  // Grantee-role integrity: no silent dead grants.
  assert.match(sql, /validate_entry_access_grant_grantee_role/);
  assert.match(sql, /tenant_role_definitions d[\s\S]*coalesce\(new\.grantee_tenant_id, new\.tenant_id\)/);
});

test('has_entry_grant: write implies read, manage never grantable, liveness enforced in-helper', async () => {
  const sql = await read('migrations/202612080003_entry_access_grants.sql');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.has_entry_grant'),
    sql.indexOf('create or replace function public.my_entry_grant_policy'),
  );
  assert.match(fn, /g\.revoked_at is null/);
  assert.match(fn, /g\.expires_at is null or g\.expires_at > now\(\)/);
  assert.match(fn, /p_permission = 'read' and g\.permission in \('read', 'write', 'manage'\)/);
  assert.match(fn, /p_permission = 'write' and g\.permission in \('write', 'manage'\)/);
  // No anonymous reach: grantee match requires caller claims (tenant/user/sub pair).
  assert.match(fn, /grantee_kind = 'sub_tenant'/);
  assert.match(fn, /current_sub_tenant_id\(\)/);
  assert.match(fn, /grantee_kind = 'user' and g\.grantee_user_id = public\.current_user_id\(\)/);
});

test('my_entry_grant_policy returns null when ANY matching grant is unbound (most permissive wins)', async () => {
  const sql = await read('migrations/202612080003_entry_access_grants.sql');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.my_entry_grant_policy'),
    sql.indexOf('create or replace function public.project_object_data_by_policy'),
  );
  assert.match(fn, /bool_or\(g\.object_policy_id is null\) then null/);
});

// ── CI-17: objects enforcement is RPC-level only ─────────────────────────────

test('objects grant enforcement re-issues the RPCs; table SELECT stays staff-tier', async () => {
  const enforcement = await read('migrations/202612080004_entry_grant_object_enforcement.sql');
  // No SELECT policy on objects is touched by this migration (CI-17).
  assert.ok(!/create policy[\s\S]{0,80}on public\.objects/i.test(enforcement));
  // patch_object: scope failure falls back to a live 'write' grant check.
  const patch = enforcement.slice(
    enforcement.indexOf('create or replace function public.patch_object'),
    enforcement.indexOf('revoke execute on function public.patch_object'),
  );
  assert.match(patch, /has_entry_grant\('object', p_object_id, 'write'\)/);
  assert.match(patch, /v_grant_path := true/);
  assert.match(patch, /project_object_data_by_policy\(v_data, v_policy\)/);
  // get_object: grant reads require published (never drafts, K15).
  const getObject = enforcement.slice(
    enforcement.indexOf('create or replace function public.get_object'),
    enforcement.indexOf('revoke execute on function public.get_object'),
  );
  assert.match(getObject, /has_entry_grant\('object', p_object_id, 'read'\)/);
  assert.match(getObject, /\(v_row\.status\)::text <> 'published' then\s+return null/);
  // list_objects_for_caller: scope-first projection ordering (same-tenant staff
  // never narrowed by a coincidental bound grant).
  const list = enforcement.slice(
    enforcement.indexOf('create or replace function public.list_objects_for_caller'),
    enforcement.indexOf('revoke execute on function public.list_objects_for_caller'),
  );
  const caseBlock = list.slice(list.indexOf('case'), list.indexOf('end,\n    o.updated_at'));
  const scopePos = caseBlock.indexOf('can_access_tenant_scope');
  const policyPos = caseBlock.indexOf('gp.policy_id is not null');
  assert.ok(scopePos > -1 && policyPos > scopePos, 'scope path must be evaluated before the grant policy');
});

test('grant arm in list_objects_for_caller is not sub-tenant-claim-filtered (grant is scope-specific)', async () => {
  const enforcement = await read('migrations/202612080004_entry_grant_object_enforcement.sql');
  const list = enforcement.slice(
    enforcement.indexOf('create or replace function public.list_objects_for_caller'),
    enforcement.indexOf('revoke execute on function public.list_objects_for_caller'),
  );
  const grantArm = list.slice(list.indexOf("-- Grant arm"), list.indexOf('order by o.updated_at'));
  assert.match(grantArm, /has_entry_grant\('object', o\.id, 'read'\)/);
  assert.ok(!grantArm.includes('v_sub_tenant'), 'grant arm must not filter by the caller sub-tenant claim');
});

// ── Route contracts ──────────────────────────────────────────────────────────

test('entry grants route: manage is never grantable, trigger errors map to clean 4xx', async () => {
  const route = await read('api/routes/entryGrants.ts');
  assert.match(route, /PERMISSIONS = \['read', 'write'\]/);
  assert.match(route, /P0003/);
  assert.match(route, /23505/);
  assert.match(route, /revoked_at: new Date\(\)\.toISOString\(\)/);
});

test('entry grants service and panel exist and are wired into the object editor', async () => {
  const editor = await read('src/pages/ObjectEditor.tsx');
  assert.match(editor, /EntryGrantsPanel/);
  assert.match(editor, /entryType="object"/);
  const service = await read('src/services/entryGrantsService.ts');
  assert.match(service, /\/api\/entries\//);
  const panel = await read('src/components/objects/EntryGrantsPanel.tsx');
  assert.match(panel, /revokeEntryGrant/);
});

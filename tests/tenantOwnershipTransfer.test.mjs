/**
 * Static contract tests for the tenant ownership pointer + audited transfer
 * (specs/changes/2026-12-22-tenant-ownership-transfer.md, migration
 * 202612220001_tenant_owner_transfer.sql).
 *
 * Wiring contracts that no runtime harness covers without a live database:
 * the pointer is metadata ONLY (the auth hook and every RLS helper must keep
 * deriving claims/access from tenant_users memberships — invariant CI-6),
 * the invariant trigger/repair-trigger pair, and the service-key-only RPC
 * contract. The live-DB matrix (transfer / auto-release / invariant
 * rejection / backfill fallback) remains a manual fixture.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const ROOT = join(import.meta.dirname, '..');
const MIGRATION = '202612220001_tenant_owner_transfer.sql';

const readMigration = () => readFile(join(ROOT, 'migrations', MIGRATION), 'utf8');
const readFileAt = (path) => readFile(join(ROOT, path), 'utf8');

test('ownership migration is registered above the repair-RPC tail', async () => {
  const index = MIGRATION_ORDER_CORE.indexOf(MIGRATION);
  assert.ok(index > 0, 'ownership migration must be registered in MIGRATION_ORDER_CORE');
  assert.equal(
    MIGRATION_ORDER_CORE[MIGRATION_ORDER_CORE.length - 1],
    '202610120001_repair_catalogue_product_aggregate_rpcs.sql',
    'repair-RPC tail must stay last',
  );
  assert.ok(
    index < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'),
    'ownership migration must run before the repair-RPC tail',
  );
});

test('pointer column is nullable metadata with idempotent add', async () => {
  const sql = await readMigration();
  // Nullable + ON DELETE SET NULL: ownerless tenants are a valid state; user
  // deletion must never fail because of the pointer.
  assert.match(sql, /add column if not exists owner_user_id uuid null references public\.user_profile\(user_id\) on delete set null/);
  assert.match(sql, /create index if not exists idx_tenants_owner_user_id/);
});

test('backfill chain: created_by → earliest active root admin → logged NULL', async () => {
  const sql = await readMigration();
  // Primary: creator with surviving active root-scope membership.
  assert.match(sql, /set owner_user_id = t\.created_by/);
  assert.match(sql, /and tu\.user_id = t\.created_by\s*\n\s*and tu\.status = 'active'/);
  // Fallback: earliest active root-scope admin member.
  assert.match(sql, /and tu\.is_tenant_admin\s*\n\s*and tu\.sub_tenant_id is null\s*\n\s*order by tu\.created_at asc/);
  // Unresolvable tenants are logged, never guessed.
  assert.match(sql, /raise warning 'tenant % \(%\) has no resolvable owner/);
});

test('new tenants get their owner pointer from the creator', async () => {
  const sql = await readMigration();
  assert.match(sql, /create trigger trg_tenants_sync_owner_on_insert\s*\n\s*before insert on public\.tenants/);
  assert.match(sql, /new\.owner_user_id := coalesce\(new\.owner_user_id, new\.created_by\)/);
});

test('invariant is a DEFERRED constraint trigger (never false-rejects bootstrap)', async () => {
  const sql = await readMigration();
  // Deferred so the AFTER-INSERT membership bootstrap (202605240001) and the
  // transfer RPC always complete before the check fires at COMMIT.
  assert.match(sql, /create constraint trigger trg_tenants_owner_membership_invariant/);
  assert.match(sql, /deferrable initially deferred/);
  // Invariant: non-null owner requires an ACTIVE root-scope membership.
  const fnMatch = sql.match(/validate_tenant_owner_membership\(\)[\s\S]*?as \$\$([\s\S]*?)\$\$;/);
  assert.ok(fnMatch, 'invariant function must be parseable');
  assert.match(fnMatch[1], /tu\.status = 'active'/);
  assert.match(fnMatch[1], /tu\.sub_tenant_id is null/);
  assert.match(fnMatch[1], /raise exception/);
});

test('owner-membership death releases the pointer (auto-release, never blocks)', async () => {
  const sql = await readMigration();
  // Fires on row delete AND on the status flip leaving 'active' (covers
  // support-grant revocation → suspension and user-deletion cascades).
  assert.match(sql, /create trigger trg_tenant_users_release_orphaned_owner_delete\s*\n\s*after delete on public\.tenant_users/);
  assert.match(sql, /create trigger trg_tenant_users_release_orphaned_owner_status\s*\n\s*after update of status on public\.tenant_users\s*\n\s*for each row\s*\n\s*when \(old\.status = 'active' and new\.status <> 'active'\)/);
  // Release writes an audit row instead of blocking the removal.
  assert.match(sql, /'auto-release'/);
  assert.match(sql, /set owner_user_id = null\s*\n\s*where t\.id = v_tenant/);
});

test('transfer RPC materializes the membership — the pointer is never a claim source', async () => {
  const sql = await readMigration();
  assert.match(sql, /create or replace function public\.transfer_tenant_ownership\(/);
  assert.match(sql, /security definer/);
  // Reason is mandatory (audit discipline).
  assert.match(sql, /a non-empty reason is required/);
  // Membership materialization uses the shipped expression-index conflict
  // target (root-scope row), same pattern as the sub-workspace lifecycle.
  assert.match(
    sql,
    /on conflict \(tenant_id, user_id, coalesce\(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid\)\) do update/,
  );
  assert.match(sql, /set is_tenant_admin = true/);
  // Audit row per transfer.
  assert.match(sql, /insert into public\.tenant_ownership_transfers/);
  // Service-key / operator-runbook only: revoked from interactive roles,
  // granted to the backend service role.
  assert.match(sql, /revoke execute on function public\.transfer_tenant_ownership\(uuid, uuid, text\) from anon, authenticated, public/);
  assert.match(sql, /grant execute on function public\.transfer_tenant_ownership\(uuid, uuid, text\) to service_role/);
});

test('hook and RLS helpers never read the tenants owner pointer (CI-6 boundary)', async () => {
  // The pointer must stay metadata: claims derive solely from active
  // tenant_users memberships. Row-level owner columns (objects.owner_user_id
  // & co.) are unaffected — only the TENANTS pointer is forbidden here.
  const hookBodies = [
    '202612010002_custom_access_token_hook_v2.sql',
    '202612060001_custom_access_token_hook_v2_hotfix.sql',
    '202612160002_sub_tenant_sso_audiences.sql',
  ];
  for (const file of hookBodies) {
    const sql = await readFileAt(join('migrations', file));
    assert.ok(
      !sql.includes('owner_user_id'),
      `${file} (auth hook) must not reference owner_user_id in any form`,
    );
  }
  const rlsHelpers = [
    '202612010006_tenant_support_grants.sql',
    '202612010007_rls_hard_tenancy_cutover.sql',
  ];
  for (const file of rlsHelpers) {
    const sql = await readFileAt(join('migrations', file));
    assert.ok(
      !sql.includes('tenants.owner_user_id'),
      `${file} must not read tenants.owner_user_id as a claim/access source`,
    );
  }
});

test('operator runbook exposes transfer-owner via the audited RPC', async () => {
  const script = await readFileAt('scripts/support-access.mjs');
  assert.match(script, /transfer-owner/);
  assert.match(script, /public\.transfer_tenant_ownership\(/);
  // No raw owner_user_id writes in the runbook — the RPC is the only path.
  assert.doesNotMatch(script, /set owner_user_id/);
});

/**
 * Static contract tests for the Sub-Workspace Lifecycle & Organization
 * Onboarding plan (specs/plans/sub-workspace-lifecycle-and-organization-
 * onboarding.md). Verifies the migration contracts that are checkable
 * without a live database; the RLS matrix and RPC conformance suites need a
 * live Postgres and are listed in the plan §6.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const ROOT = join(import.meta.dirname, '..');
const MIGRATIONS = join(ROOT, 'migrations');

const LIFECYCLE = '202612140001_sub_workspace_lifecycle.sql';
const ISOLATION = '202612140002_sub_tenant_isolation_hardening.sql';
const REPAIR_TAIL = '202610120001_repair_catalogue_product_aggregate_rpcs.sql';

const readMigration = (name) => readFile(join(MIGRATIONS, name), 'utf8');

test('chunk 1.6 migrations contain no single-argument nullif() calls (42601 guard)', async () => {
  // nullif requires exactly two arguments — a one-arg call is a 42601 syntax
  // error that only surfaces at migration time (no local SQL parse gate).
  for (const name of [LIFECYCLE, ISOLATION]) {
    const sql = await readMigration(name);
    const match = sql.match(/nullif\s*\([^,()]*\)/);
    assert.ok(!match, `${name}: single-argument nullif() found: ${match?.[0]}`);
  }
});

test('chunk 1.6 migrations are registered between the entry-grant slices and the repair tail', () => {
  for (const name of [LIFECYCLE, ISOLATION]) {
    const index = MIGRATION_ORDER_CORE.indexOf(name);
    assert.ok(index > -1, `${name} missing from MIGRATION_ORDER_CORE`);
    assert.ok(
      index > MIGRATION_ORDER_CORE.indexOf('202612080006_entry_grant_products_events.sql'),
      `${name} must run after the entry-grant substrate`,
    );
    assert.ok(index < MIGRATION_ORDER_CORE.indexOf(REPAIR_TAIL), `${name} must stay above the repair tail`);
  }
  assert.ok(
    MIGRATION_ORDER_CORE.indexOf(LIFECYCLE) < MIGRATION_ORDER_CORE.indexOf(ISOLATION),
    'the isolation hardening must run after the lifecycle foundation',
  );
});

test('sub_tenants carries kind + bound_user_id with the per-kind consistency check', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(sql, /add column if not exists kind text not null default 'explicit'/);
  assert.match(sql, /add column if not exists bound_user_id uuid null references auth\.users\(id\) on delete set null/);
  assert.match(
    sql,
    /kind = 'user_bound' and bound_user_id is not null[\s\S]*?kind = 'explicit' and bound_user_id is null/,
    'the consistency check must tie bound_user_id to the kind',
  );
});

test('tenant_users binding trigger enforces the 1:1 binding and blocks archived sub-workspaces (CI-23)', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(sql, /validate_tenant_users_sub_tenant_binding/);
  assert.match(sql, /is user-bound to/);
  // 1:1: only the bound user can hold a user_bound membership, keyed on
  // bound_user_id — NOT created_by (which records the inviting admin).
  assert.match(sql, /v_kind = 'user_bound' and new\.user_id is distinct from v_bound_user/);
  // Archived binding block at the DB layer.
  assert.match(sql, /v_status is distinct from 'active'/);
  assert.match(
    sql,
    /before insert or update of sub_tenant_id, user_id, status on public\.tenant_users/,
  );
});

test('membership removal clears an orphaned active_tenant_id (CI-25)', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(sql, /clear_orphaned_active_tenant/);
  assert.match(sql, /after delete on public\.tenant_users/);
  assert.match(
    sql,
    /after update of status on public\.tenant_users[\s\S]*?when \(old\.status = 'active' and new\.status <> 'active'\)/,
  );
});

test('provision_user_bound_sub_tenant is service_role-only and records the inviting admin', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(
    sql,
    /provision_user_bound_sub_tenant\(\s*p_tenant_id uuid,\s*p_user_id uuid,\s*p_username text,\s*p_actor_user_id uuid default null\s*\)/,
  );
  assert.match(
    sql,
    /'user_bound', p_user_id,\s*coalesce\(p_actor_user_id, p_user_id\)\)/,
    'created_by records the inviting admin when one is supplied, else the user themselves',
  );
  // Privilege model: no authenticated/anon surface (PostgREST cannot provision
  // user_bound sub-workspaces in foreign tenants).
  assert.match(
    sql,
    /revoke execute on function public\.provision_user_bound_sub_tenant\(uuid, uuid, text, uuid\)\s*from anon, authenticated, public/,
  );
  assert.match(
    sql,
    /grant execute on function public\.provision_user_bound_sub_tenant\(uuid, uuid, text, uuid\)\s*to service_role/,
  );
});

test('delete_sub_tenant keys authority on the explicit actor, revokes pinned PATs and uses writable link status (CI-21, D22/D29)', async () => {
  const sql = await readMigration(LIFECYCLE);
  // Explicit actor parameter — current_user_id() is NULL under service_role.
  assert.match(
    sql,
    /delete_sub_tenant\(\s*p_sub_tenant_id uuid,\s*p_actor_user_id uuid,\s*p_content_mode text default 'reassign'\s*\)/,
  );
  assert.match(sql, /tu\.user_id = p_actor_user_id/);
  assert.match(sql, /tu\.sub_tenant_id is null/);
  assert.match(sql, /tu\.is_tenant_admin/);
  assert.match(sql, /tsg\.revoked_at is null and tsg\.expires_at > now\(\)/);
  // PATs pinned to the deleted sub-workspace are revoked BEFORE the row
  // delete — never re-scoped via the ON DELETE SET NULL FK.
  const revokeIndex = sql.indexOf('update public.api_tokens');
  const deleteIndex = sql.indexOf('delete from public.sub_tenants where id = p_sub_tenant_id');
  assert.ok(revokeIndex > -1 && deleteIndex > -1 && revokeIndex < deleteIndex,
    'PAT revocation must precede the sub_tenants row delete');
  assert.match(sql, /where pinned_sub_tenant_id = p_sub_tenant_id and revoked_at is null/);
  // 'expired' is not a writable status under the 202612080002 check constraint.
  assert.match(sql, /set status = 'revoked'/);
  assert.ok(!/status = 'expired'/.test(sql), "'expired' must never be written");
  // service_role-only.
  assert.match(
    sql,
    /revoke execute on function public\.delete_sub_tenant\(uuid, uuid, text\)\s*from anon, authenticated, public/,
  );
  assert.match(
    sql,
    /grant execute on function public\.delete_sub_tenant\(uuid, uuid, text\) to service_role/,
  );
  // Content disposition: reassign to root is the default, hard delete explicit.
  assert.match(sql, /p_content_mode not in \('reassign', 'delete'\)/);
  assert.match(sql, /set slug = v_candidate, sub_tenant_id = null/);
  assert.match(sql, /delete from public\.objects where sub_tenant_id = p_sub_tenant_id/);
  // Entry grants referencing the sub-tenant are removed.
  assert.match(sql, /delete from public\.entry_access_grants\s*where grantee_kind = 'sub_tenant'/);
  // Audit records the actor.
  assert.match(sql, /action, actor_user_id, content_mode/);
});

test('new workspaces are born with built-in tenant-role definitions', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(sql, /seed_builtin_tenant_role_definitions/);
  assert.match(sql, /after insert on public\.tenants/);
  assert.match(sql, /\('member'\), \('editor'\), \('tenant-admin'\)/);
  // One-time idempotent backfill for tenants missing built-ins.
  assert.match(sql, /from public\.tenants t\s*cross join \(values \('member'\), \('editor'\), \('tenant-admin'\)\)/);
});

test('sub_tenants RLS select is narrowed to own sub-workspaces for sub-tenant members (CI-26)', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(sql, /bound_user_id = public\.current_user_id\(\)/);
  assert.match(sql, /or public\.is_tenant_root_member\(tenant_id\)/);
  assert.ok(!/using \(public\.is_tenant_member\(tenant_id\)\);/.test(
    sql.slice(sql.indexOf('tenant_member_select_sub_tenants')),
  ), 'the scope-blind member arm must be gone from the select policy');
});

test('bootstrap membership upserts target the scope-unique index (42P10 repair)', async () => {
  const sql = await readMigration(LIFECYCLE);
  const conflictTarget = /on conflict \(tenant_id, user_id, coalesce\(sub_tenant_id, '00000000-0000-0000-0000-000000000000'::uuid\)\) do update/;
  const ensureSection = sql.slice(sql.indexOf('create or replace function public.ensure_default_tenant_for_user'));
  const membershipSection = sql.slice(sql.indexOf('create or replace function public.create_default_tenant_membership'));
  assert.match(ensureSection, conflictTarget);
  assert.match(membershipSection, conflictTarget);
});

test('the per-user self-service flag and cap config key exist', async () => {
  const sql = await readMigration(LIFECYCLE);
  assert.match(
    sql,
    /add column if not exists allow_independent_workspace boolean not null default true/,
  );
});

test('isolation hardening narrows the bare is_tenant_member select policies to root members', async () => {
  const sql = await readMigration(ISOLATION);
  for (const policy of [
    'tenant_member_select_object_role_policies',
    'tenant_admin_select_frontend_publish_tokens',
    'tenant_member_select_tenant_registration_links',
    'tenant_member_select_tenant_role_definitions',
  ]) {
    const start = sql.indexOf(`create policy "${policy}"`);
    assert.ok(start > -1, `${policy} missing`);
    const section = sql.slice(start, start + 400);
    assert.match(section, /public\.is_tenant_root_member\(tenant_id\)/,
      `${policy} must be root-member scoped`);
    assert.ok(!/is_tenant_member\(tenant_id\)/.test(section),
      `${policy} must no longer use the scope-blind member arm`);
  }
  // Custom-field definitions keep the content-admin arm but lose the member arm.
  assert.match(sql, /public\.is_content_admin\(\) or public\.is_tenant_root_member\(tenant_id\)/);
});

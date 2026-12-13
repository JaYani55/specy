import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  classifyLinkState,
  generateRegistrationToken,
  hashRegistrationToken,
  isRegistrationToken,
  remainingUses,
  validateLinkCreateInput,
  validateNewAccountAcceptInput,
  REGISTRATION_TOKEN_PREFIX,
} from '../api/lib/tenantRegistration.ts';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// ── Registration tokens ──────────────────────────────────────────────────────

test('generateRegistrationToken produces a trl_ 32-byte token with a display prefix', () => {
  const token = generateRegistrationToken();
  assert.ok(token.raw.startsWith(REGISTRATION_TOKEN_PREFIX));
  assert.ok(token.raw.length > REGISTRATION_TOKEN_PREFIX.length + 40);
  assert.ok(token.displayPrefix.startsWith(REGISTRATION_TOKEN_PREFIX));
  assert.ok(isRegistrationToken(token.raw));
});

test('isRegistrationToken rejects foreign shapes', () => {
  assert.equal(isRegistrationToken('spc_abcdefghijklmnop'), false);
  assert.equal(isRegistrationToken('trl_'), false);
  assert.equal(isRegistrationToken(null), false);
  assert.equal(isRegistrationToken(undefined), false);
});

test('hashRegistrationToken stores only a SHA-256 hex digest (K12)', async () => {
  const token = generateRegistrationToken();
  const hash = await hashRegistrationToken(token.raw);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, token.raw);
});

// ── Link creation input (D15 mode semantics) ────────────────────────────────

test('validateLinkCreateInput requires a label and rejects reserved tenant-admin roles', () => {
  assert.ok(validateLinkCreateInput({ label: '' }).error);
  assert.ok(validateLinkCreateInput({ label: 'x'.repeat(101) }).error);
  const reserved = validateLinkCreateInput({ label: 'b2c', tenant_roles: ['tenant-admin'] });
  assert.match(reserved.error, /reserviert/);
});

test('validateLinkCreateInput accepts per-registration mode (no sub_tenant_id) and validates the rest', () => {
  const ok = validateLinkCreateInput({
    label: 'B2Csignup',
    tenant_roles: ['member', 'member'],
    max_registrations: 50,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.subTenantId, null);
  assert.deepEqual(ok.value.tenantRoles, ['member']);
  assert.equal(ok.value.maxRegistrations, 50);

  assert.ok(validateLinkCreateInput({ label: 'b2c', max_registrations: 0 }).error);
  assert.ok(validateLinkCreateInput({ label: 'b2c', expires_at: new Date(Date.now() - 1000).toISOString() }).error);
  assert.ok(validateLinkCreateInput({ label: 'b2c', sub_tenant_id: 'not-a-uuid' }).error);
});

// ── Link state classification + remaining uses ──────────────────────────────

test('classifyLinkState reports revoked, expired, exhausted and active links', () => {
  const base = { status: 'active', expires_at: null, max_registrations: null, registration_count: 0 };
  assert.deepEqual(classifyLinkState(base), { active: true, reason: null });
  assert.deepEqual(classifyLinkState({ ...base, status: 'revoked' }), { active: false, reason: 'revoked' });
  assert.deepEqual(
    classifyLinkState({ ...base, expires_at: new Date(Date.now() - 1000).toISOString() }),
    { active: false, reason: 'expired' },
  );
  assert.deepEqual(
    classifyLinkState({ ...base, max_registrations: 5, registration_count: 5 }),
    { active: false, reason: 'exhausted' },
  );
});

test('remainingUses returns null for unlimited links and clamps at zero', () => {
  assert.equal(remainingUses({ max_registrations: null, registration_count: 100 }), null);
  assert.equal(remainingUses({ max_registrations: 5, registration_count: 2 }), 3);
  assert.equal(remainingUses({ max_registrations: 5, registration_count: 9 }), 0);
});

// ── New-account acceptance input (K12 rule parity) ───────────────────────────

test('validateNewAccountAcceptInput enforces the invitation-lifecycle rules', () => {
  const token = generateRegistrationToken().raw;
  assert.ok(validateNewAccountAcceptInput({ token: 'trl_bogus', email: 'a@b.de', username: 'anna', password: 'longenough' }));
  assert.ok(validateNewAccountAcceptInput({ token, email: 'nope', username: 'anna', password: 'longenough' }));
  assert.ok(validateNewAccountAcceptInput({ token, email: 'a@b.de', username: 'a', password: 'longenough' }));
  assert.ok(validateNewAccountAcceptInput({ token, email: 'a@b.de', username: 'anna', password: 'short' }));
  assert.equal(validateNewAccountAcceptInput({ token, email: 'a@b.de', username: 'anna', password: 'longenough' }), null);
});

// ── Migration contracts (static SQL assertions) ──────────────────────────────

test('tenant-role migrations are registered above the repair-RPC tail in dependency order', () => {
  const rolesIdx = MIGRATION_ORDER_CORE.indexOf('202612080001_tenant_role_definitions.sql');
  const linksIdx = MIGRATION_ORDER_CORE.indexOf('202612080002_tenant_registration_links.sql');
  const repairIdx = MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql');
  assert.ok(rolesIdx > -1 && linksIdx > -1);
  assert.ok(rolesIdx < linksIdx, 'Phase C (definitions) must land before Phase B (links)');
  assert.ok(linksIdx < repairIdx, 'K6: new migrations stay above the repair-RPC tail');
  assert.ok(MIGRATION_ORDER_CORE.includes('202612080001_tenant_role_definitions.sql'));
});

test('tenant_roles validation trigger rejects unknown roles and the reserved tenant-admin builtin', async () => {
  const sql = await read('migrations/202612080001_tenant_role_definitions.sql');
  assert.match(sql, /validate_tenant_roles_write/);
  assert.match(sql, /the built-in "tenant-admin" is reserved and cannot be assigned as a role/);
  assert.match(sql, /unknown role "%"/);
  assert.match(sql, /validate_object_role_policy_name/);
  assert.match(sql, /protect_builtin_tenant_role_definitions/);
  // Integrity backfill preserves in-use free-form role names as definitions.
  assert.match(sql, /cross join lateral unnest\(tu\.tenant_roles\)/);
  assert.match(sql, /insert into public\.tenant_role_definitions[\s\S]*from public\.tenants t[\s\S]*on conflict \(tenant_id, lower\(name\)\) do nothing/);
});

test('has_tenant_role honours the support-grant liveness rules (202612010006 pattern)', async () => {
  const sql = await read('migrations/202612080001_tenant_role_definitions.sql');
  const helper = sql.slice(sql.indexOf('create or replace function public.has_tenant_role'), sql.indexOf('create or replace function public.current_tenant_role'));
  assert.match(helper, /tenant_support_grants tsg/);
  assert.match(helper, /tsg\.revoked_at is null and tsg\.expires_at > now\(\)/);
});

test('list_my_tenant_permissions is not reachable by anon', async () => {
  const sql = await read('migrations/202612080001_tenant_role_definitions.sql');
  assert.match(sql, /revoke execute on function public\.list_my_tenant_permissions\(uuid\) from anon/);
  assert.match(sql, /grant execute on function public\.list_my_tenant_permissions\(uuid\) to authenticated/);
});

test('registration links: token hash is member-unreadable and consumption is service-role only', async () => {
  const sql = await read('migrations/202612080002_tenant_registration_links.sql');
  assert.match(sql, /revoke select \(token_hash\) on public\.tenant_registration_links from authenticated/);
  assert.match(sql, /grant execute on function public\.consume_tenant_registration_link\(text\) to service_role/);
  assert.match(sql, /revoke execute on function public\.consume_tenant_registration_link\(text\) from authenticated/);
});

test('consume_tenant_registration_link is the atomic over-acceptance guard', async () => {
  const sql = await read('migrations/202612080002_tenant_registration_links.sql');
  const fn = sql.slice(sql.indexOf('create or replace function public.consume_tenant_registration_link'));
  assert.match(fn, /status = 'active'/);
  assert.match(fn, /expires_at is null or l\.expires_at > now\(\)/);
  assert.match(fn, /max_registrations is null or l\.registration_count < l\.max_registrations/);
  assert.match(fn, /registration_count = l\.registration_count \+ 1/);
});

// ── Route contracts ──────────────────────────────────────────────────────────

test('accept route: personas, idempotent already-member path, kill-switch, S2S PAT checks', async () => {
  const route = await read('api/routes/tenantRegistration.ts');
  // Kill-switch (D14) → 404 platform-wide.
  assert.match(route, /getTenantRegistrationEnabled\(c\.env\)/);
  // Persona 1 idempotency: no consumption on the already-member path.
  assert.match(route, /idempotent: true/);
  assert.match(route, /switch_active_tenant/);
  // Insert-only membership semantics — no silent revival (plan §3.3).
  assert.ok(!/\.upsert\(\s*\{[^}]*tenant_id: linkRow\.tenant_id/s.test(route.replace(/\n/g, '\n')), 'membership insert must never be an upsert');
  assert.match(route, /code: 'account_exists'/);
  // S2S (D20): PAT must be pinned to the link's tenant and carry the audience.
  assert.match(route, /row\.pinned_tenant_id !== linkRow\.tenant_id/);
  assert.match(route, /CUSTOMER_APP_AUDIENCE/);
  assert.match(route, /mintSupabaseSession/);
  // Audit on acceptance.
  assert.match(route, /action: 'accept'/);
});

test('sub-tenant management route enforces admin-only writes and never mints the NULL wildcard (CI-19)', async () => {
  const route = await read('api/routes/subTenants.ts');
  assert.match(route, /requireTenantRole\(c, tenantId, \[\]\)/);
  assert.match(route, /requireTenantMember\(c, tenantId\)/);
  // tenant_users is read-only here (member counts / member lists) — B0 must
  // never write memberships (member lifecycle lives in Phase B/D).
  assert.doesNotMatch(route, /from\('tenant_users'\)[\s\S]{0,200}\.(insert|update|delete)\(/);
  assert.match(route, /status !== 'active' && body\.status !== 'archived'/);
});

test('tenant role routes never bypass the DB validation layer', async () => {
  const route = await read('api/routes/tenantRoles.ts');
  assert.match(route, /RESERVED_ROLE_NAMES/);
  assert.match(route, /is_builtin/);
  // Deletion refusal while in use (tenant_users / object_role_policies).
  assert.match(route, /contains\('tenant_roles'/);
  assert.match(route, /object_role_policies/);
});

// ── Public lookup display contract (inviter headline, workspace badge) ───────

test('registration lookup returns the inviter username and workspace name for display', async () => {
  const route = await read('api/routes/tenantRegistration.ts');
  // The lookup must fetch the link creator's profile …
  assert.match(route, /select\('id, tenant_id, created_by, registration_form_id, sub_tenant_id, label, status, tenant_roles, max_registrations, registration_count, expires_at'\)/);
  assert.match(route, /from\('user_profile'\)[\s\S]{0,120}\.select\('Username'\)/);
  // … and expose both display fields to the public page.
  assert.match(route, /inviter_username: inviterUsername/);
  assert.match(route, /organization_name: tenant\?\.name \?\? null/);
});

test('invitation page shows the inviter in the headline and the workspace as the scope badge', async () => {
  const page = await read('src/pages/RegisterLink.tsx');
  // Headline: inviter username first (org name as legacy fallback, then generic).
  assert.match(page, /lookup\.inviter_username \?\? lookup\.organization_name \?\?/);
  // Badge: the workspace name replaces the generic "Own area" label.
  assert.match(page, /lookup\.organization_name \?\? \(de \? "Eigener Bereich" : "Own area"\)/);
  // The stale-name guard: the headline must not use organization_name alone anymore.
  assert.doesNotMatch(page, /\$\{lookup\.organization_name \?\? "Der Arbeitsbereich"\}/);
});

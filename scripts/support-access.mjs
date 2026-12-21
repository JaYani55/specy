#!/usr/bin/env node
/**
 * support-access.mjs — operator runbook for super-admin workspace access
 * (RBAC Rework Phase C item 7, specs/plans/rbac-rework.md).
 *
 * Under hard tenancy a super-admin holds NO implicit tenant content access.
 * To work in a workspace, a super-admin becomes a member like any other user:
 * this script self-grants a time-boxed `tenant_users` membership backed by a
 * `tenant_support_grants` ledger row. There is deliberately NO API route, no
 * console surface and no MCP tool for this — the ledger + audit trail is the
 * only invocation path.
 *
 * Usage:
 *   node scripts/support-access.mjs grant  --tenant <uuid|slug> --reason "..." [--hours 8] [--admin]
 *   node scripts/support-access.mjs revoke --tenant <uuid|slug>
 *   node scripts/support-access.mjs list
 *   node scripts/support-access.mjs transfer-owner --tenant <uuid> --email <user email> --reason "..."
 *
 * transfer-owner moves tenants.owner_user_id to the target user via the
 * service-key-only RPC transfer_tenant_ownership() (202612220001) — it
 * atomically re-points the owner AND materializes the new owner's root-scope
 * admin membership, writing an audit row. Never edit owner_user_id with raw
 * SQL: the deferred invariant trigger rejects owners without an active
 * membership, and the RPC is the only audited path.
 *
 * Requires SUPABASE_ACCESS_TOKEN (or prompts once, masked) and SUPABASE_URL —
 * SQL runs through the Supabase Management API with project-owner privileges,
 * so the RLS on the ledger does not apply (this is the sanctioned operator path).
 */

import { loadDotEnv } from './lib/env.mjs';
import { getSupabaseUrl, extractProjectRef, runSqlQuery } from './lib/remote-sql.mjs';

const c = { reset: '\x1b[0m', bold: '\x1b[1m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const log = (...a) => console.log(...a);
const info = (m) => log(`${c.cyan}i${c.reset}  ${m}`);
const okMsg = (m) => log(`${c.green}✓${c.reset}  ${m}`);
const fail = (m) => log(`${c.red}✗${c.reset}  ${m}`);

const MAX_DURATION_HOURS = 24;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tenant') args.tenant = argv[++i];
    else if (arg === '--reason') args.reason = argv[++i];
    else if (arg === '--hours') args.hours = Number(argv[++i]);
    else if (arg === '--admin') args.admin = true;
    else args._.push(arg);
  }
  return args;
}

function requireValue(value, name) {
  if (!value) {
    fail(`Missing required option ${name}.`);
    process.exit(1);
  }
  return value;
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];

  if (!getSupabaseUrl()) {
    fail('SUPABASE_URL is not configured (.env).');
    process.exit(1);
  }
  if (!process.env.SUPABASE_ACCESS_TOKEN) {
    fail('SUPABASE_ACCESS_TOKEN is required (Management API access).');
    process.exit(1);
  }
  extractProjectRef(getSupabaseUrl());

  if (command === 'list') {
    const rows = await runSqlQuery(
      `select tsg.id, tsg.tenant_id, t.name as tenant_name, tsg.support_user_id, tsg.reason,
              tsg.expires_at, tsg.revoked_at, tsg.created_at
       from public.tenant_support_grants tsg
       join public.tenants t on t.id = tsg.tenant_id
       order by tsg.created_at desc
       limit 50;`,
    );
    log(rows);
    return;
  }

  if (command === 'grant') {
    const tenant = requireValue(args.tenant, '--tenant');
    const reason = requireValue(args.reason, '--reason');
    const email = requireValue(args.email, '--email');
    if (!UUID_RE.test(tenant)) {
      fail('--tenant must be a workspace UUID.');
      process.exit(1);
    }
    const hours = Number.isFinite(args.hours) && args.hours > 0 ? args.hours : 8;
    if (hours > MAX_DURATION_HOURS) {
      fail(`Duration cap exceeded: max ${MAX_DURATION_HOURS}h per grant (requested ${hours}h).`);
      process.exit(1);
    }

    const sql = `
do $$
declare
  v_tenant uuid;
  v_support_user uuid;
  v_grant_id uuid;
begin
  select id into v_tenant from public.tenants where id = ${sqlLiteral(tenant)}::uuid;
  if v_tenant is null then
    raise exception 'Tenant not found: ${tenant}';
  end if;

  select id into v_support_user from auth.users where email = ${sqlLiteral(email)} limit 1;
  if v_support_user is null then
    raise exception 'Account not found: ${email}';
  end if;

  if not exists (
    select 1 from public.user_roles ur
    join public.roles r on r.id = ur.role_id
    where ur.user_id = v_support_user and r.name = 'super-admin'
  ) then
    raise exception 'Account does not hold the super-admin role: ${email}';
  end if;

  insert into public.tenant_support_grants (tenant_id, support_user_id, granted_by, reason, expires_at)
  values (v_tenant, v_support_user, v_support_user, ${sqlLiteral(reason)},
          now() + interval '${hours} hours')
  returning id into v_grant_id;

  insert into public.tenant_users (tenant_id, user_id, is_tenant_admin, status, support_grant_id)
  values (v_tenant, v_support_user, ${args.admin ? 'true' : 'false'}, 'active', v_grant_id)
  on conflict do nothing;

  raise notice 'Grant % created for tenant %', v_grant_id, v_tenant;
end $$;`;
    await runSqlQuery(sql);
    okMsg(`Self-grant created: ${hours}h${args.admin ? ' (tenant-admin)' : ''} in tenant ${tenant}.`);
    info(`Revoke anytime: node scripts/support-access.mjs revoke --tenant ${tenant} --email ${email}`);
    return;
  }

  if (command === 'revoke') {
    const tenant = requireValue(args.tenant, '--tenant');
    const email = requireValue(args.email, '--email');
    if (!UUID_RE.test(tenant)) {
      fail('--tenant must be a workspace UUID.');
      process.exit(1);
    }
    const sql = `
do $$
declare
  v_count int;
begin
  update public.tenant_support_grants tsg
  set revoked_at = now()
  from auth.users u
  where u.id = tsg.support_user_id
    and u.email = ${sqlLiteral(email)}
    and tsg.tenant_id = ${sqlLiteral(tenant)}::uuid
    and tsg.revoked_at is null;
  get diagnostics v_count = row_count;
  raise notice 'Revoked % grant(s)', v_count;
end $$;`;
    await runSqlQuery(sql);
    okMsg('Grant revoked — the linked membership is suspended via trigger (immediate RLS cutoff).');
    return;
  }

  if (command === 'transfer-owner') {
    const tenant = requireValue(args.tenant, '--tenant');
    const email = requireValue(args.email, '--email');
    const reason = requireValue(args.reason, '--reason');
    if (!UUID_RE.test(tenant)) {
      fail('--tenant must be a workspace UUID.');
      process.exit(1);
    }
    const sql = `
do $$
declare
  v_tenant uuid;
  v_new_owner uuid;
  v_old_owner uuid;
  v_result uuid;
begin
  select id into v_tenant from public.tenants where id = ${sqlLiteral(tenant)}::uuid;
  if v_tenant is null then
    raise exception 'Tenant not found: ${tenant}';
  end if;

  select id into v_new_owner from auth.users where email = ${sqlLiteral(email)} limit 1;
  if v_new_owner is null then
    raise exception 'Account not found: ${email}';
  end if;

  select owner_user_id into v_old_owner from public.tenants where id = v_tenant;

  v_result := public.transfer_tenant_ownership(v_tenant, v_new_owner, ${sqlLiteral(reason)});
  raise notice 'Ownership of tenant % transferred to user % (audit row written)', v_result, v_tenant;
end $$;`;
    await runSqlQuery(sql);
    okMsg(`Ownership of tenant ${tenant} transferred to ${email}.`);
    info('The RPC materialized the new owner\'s root-scope admin membership and wrote a tenant_ownership_transfers audit row.');
    return;
  }

  fail('Usage: support-access.mjs <grant|revoke|list|transfer-owner> --tenant <uuid> --email <email> [--reason "..."] [--hours n] [--admin]');
  process.exit(1);
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

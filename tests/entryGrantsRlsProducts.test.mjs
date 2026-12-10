import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

// ── RLS arms (202612080005) ──────────────────────────────────────────────────

test('RLS arms migration is registered after the substrate and above the repair tail', () => {
  const rlsIdx = MIGRATION_ORDER_CORE.indexOf('202612080005_entry_grant_rls_arms.sql');
  const enforcementIdx = MIGRATION_ORDER_CORE.indexOf('202612080004_entry_grant_object_enforcement.sql');
  const productsIdx = MIGRATION_ORDER_CORE.indexOf('202612080006_entry_grant_products_events.sql');
  const repairIdx = MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql');
  assert.ok(rlsIdx > enforcementIdx && productsIdx > rlsIdx && productsIdx < repairIdx);
});

test('pages/page_schemas/forms/llm_specs select arms are additive and preserve shipped closures', async () => {
  const sql = await read('migrations/202612080005_entry_grant_rls_arms.sql');
  // Shipped published closures preserved verbatim (CI-14).
  assert.match(sql, /owner_user_id is null\s+-- system-owned platform surface\s+and status = 'published'\s+and not api_token_required/);
  assert.match(sql, /share_enabled = true or api_enabled = true/);
  assert.match(sql, /tenant_id is null\s+-- global\/system specs \(CI-7\)/);
  // Grant arms appended (K15 additive).
  assert.match(sql, /has_entry_grant\('page', id, 'read'\)/);
  assert.match(sql, /has_entry_grant\('page', id, 'write'\)/);
  assert.match(sql, /has_entry_grant\('page_schema', id, 'read'\)/);
  assert.match(sql, /has_entry_grant\('page_schema', id, 'write'\)/);
  assert.match(sql, /has_entry_grant\('form', id, 'read'\)/);
  assert.match(sql, /has_entry_grant\('form', id, 'write'\)/);
});

test('CI-7: llm_specs grant arms are tenant-owned only; global specs untouched', async () => {
  const sql = await read('migrations/202612080005_entry_grant_rls_arms.sql');
  const llmSection = sql.slice(sql.indexOf('4. llm_specs'));
  assert.match(llmSection, /tenant_id is not null\s+and public\.has_entry_grant\('llm_spec', id, 'read'\)/);
  assert.match(llmSection, /tenant_id is not null\s+and public\.has_entry_grant\('llm_spec', id, 'write'\)/);
});

test('CI-15: forms_answers submissions are never grant-gated (only the read arm)', async () => {
  const sql = await read('migrations/202612080005_entry_grant_rls_arms.sql');
  assert.match(sql, /user_select_forms_answers/);
  assert.match(sql, /has_entry_grant\('form', f\.id, 'read'\)/);
  assert.ok(!/insert policy|for insert[\s\S]{0,120}forms_answers/.test(sql), 'no INSERT policy on forms_answers in this migration');
});

test('anonymous policy arms are not modified in the RLS-arms migration', async () => {
  const sql = await read('migrations/202612080005_entry_grant_rls_arms.sql');
  assert.ok(!/to anon/i.test(sql), 'anon policies must stay untouched');
});

// ── Products/events slice (202612080006) ────────────────────────────────────

test('substrate gains product (bigint key) and event types with key-shape integrity', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  assert.match(sql, /entry_type = 'product' and entry_external_id is not null and entry_id is null/);
  assert.match(sql, /entry_type <> 'product' and entry_external_id is null and entry_id is not null/);
  assert.match(sql, /alter table public\.entry_access_grants alter column entry_id drop not null/);
  assert.match(sql, /when 'event' then[\s\S]*?mentorbooking_events where id = new\.entry_id/);
  assert.match(sql, /when 'product' then[\s\S]*?mentorbooking_products where id = new\.entry_external_id/);
});

test('has_product_grant mirrors has_entry_grant semantics (write-implies-read, liveness, claim-scoped grantee)', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.has_product_grant'),
    sql.indexOf('create or replace function public.my_product_grant_policy'),
  );
  assert.match(fn, /g\.revoked_at is null/);
  assert.match(fn, /g\.expires_at is null or g\.expires_at > now\(\)/);
  assert.match(fn, /p_permission = 'read' and g\.permission in \('read', 'write', 'manage'\)/);
  assert.match(fn, /entry_external_id = p_product_id/);
});

test('aggregate-table read arms are additive (ownership branch preserved)', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  assert.match(sql, /public\.can_access_owned_row\(tenant_id, owner_user_id\)\s+or public\.has_product_grant\(id, 'read'\)/);
  assert.match(sql, /public\.can_access_owned_row\(tenant_id, owner_user_id\)\s+or public\.has_entry_grant\('event', id, 'read'\)/);
});

test('copy-on-sync: projected objects inherit live product grants; stale copies are replaced', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  const sync = sql.slice(
    sql.indexOf('create or replace function public.sync_object_grants_from_product'),
    sql.indexOf('revoke execute on function public.sync_object_grants_from_product'),
  );
  // Replace semantics: delete copies, re-insert ONLY live grants.
  assert.match(sync, /delete from public\.entry_access_grants where entry_type = 'object' and entry_id = v_projected_id/);
  assert.match(sync, /g\.revoked_at is null/);
  assert.match(sync, /g\.expires_at is null or g\.expires_at > now\(\)/);
  // The pipeline is the author: granted_by is cleared in the copy.
  assert.match(sync, /g\.object_policy_id, null, g\.expires_at/);
  // Dead-role guard: the copy can never fail the grantee-role trigger.
  assert.match(sync, /grantee_kind <> 'tenant_role'/);
  // No-op when nothing to mirror (keeps audit clean on product saves).
  assert.match(sync, /if not v_has_product_grants and not v_has_object_grants then/);
});

test('product-deleted path cleans up projected-object grants before the object row disappears', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  const syncProduct = sql.slice(
    sql.indexOf('create or replace function public.sync_product_object'),
    sql.lastIndexOf('perform set_config'),
  );
  const cleanupPos = syncProduct.indexOf('delete from public.entry_access_grants g');
  const objectsPos = syncProduct.indexOf('delete from public.objects where source_product_id');
  assert.ok(cleanupPos > -1 && objectsPos > cleanupPos, 'grants cleanup must run BEFORE the object delete');
});

test('grants trigger propagates product-grant changes without recursing on object rows', async () => {
  const sql = await read('migrations/202612080006_entry_grant_products_events.sql');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.entry_grant_product_change_trigger'),
    sql.indexOf('drop trigger if exists trg_entry_grant_product_change'),
  );
  assert.match(fn, /entry_external_id/);
  assert.match(fn, /if v_product_id is null then\s+return/);
  // Copy hook is wired into the projection writer.
  assert.match(sql, /perform public\.sync_object_grants_from_product\(target_product_id\)/);
});

test('every RAISE with a % placeholder in the grant migrations supplies a format argument', async () => {
  // Regression: 'too few parameters specified for RAISE' aborted the first
  // live migration run (paramless % inside a raise message).
  for (const path of [
    'migrations/202612080003_entry_access_grants.sql',
    'migrations/202612080004_entry_grant_object_enforcement.sql',
    'migrations/202612080005_entry_grant_rls_arms.sql',
    'migrations/202612080006_entry_grant_products_events.sql',
  ]) {
    const sql = await read(path);
    const raises = sql.match(/raise\s+(?:exception|warning|notice)\s+'(?:[^']|'')*'/g) ?? [];
    for (const raise of raises) {
      const message = raise.slice(raise.indexOf("'") + 1, raise.lastIndexOf("'"));
      const placeholders = (message.match(/(?<!%)%(?!%)/g) ?? []).length;
      if (placeholders > 0) {
        // A format argument must follow the message (", <expr>") before USING/;
        const rest = sql.slice(sql.indexOf(raise) + raise.length, sql.indexOf(raise) + raise.length + 200);
        assert.match(rest, /^\s*,/, `${path}: RAISE '${message.slice(0, 50)}…' has ${placeholders} % placeholder(s) but no format argument`);
      }
    }
  }
});

test('route supports product/event entry types (product addressed by serial id)', async () => {
  const route = await read('api/routes/entryGrants.ts');
  assert.match(route, /'product', 'event'/);
  assert.match(route, /ENTRY_TABLES/);
  assert.match(route, /mentorbooking_products/);
  assert.match(route, /entry_external_id = Number\(entryId\)/);
});

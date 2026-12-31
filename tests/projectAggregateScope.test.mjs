import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { MIGRATION_ORDER_CORE } from '../scripts/lib/migration-order.mjs';

const migration = await readFile('migrations/202612300004_aggregate_project_scope.sql', 'utf8');
const schemaRoutes = await readFile('api/routes/schemas.ts', 'utf8');
const productRoutes = await readFile('api/routes/products.ts', 'utf8');

test('aggregate page scope inheritance is guarded and precedes permission checks', () => {
  // Wiring contract: only the existing aggregate write guard may inherit a
  // project; shared schemas and ordinary direct writes keep their behavior.
  assert.match(migration, /TG_TABLE_NAME = 'pages'\s+AND NEW\.project_id IS NULL\s+AND \(v_new->>'schema_id'\) IS NOT NULL\s+AND coalesce\(current_setting\('specy\.event_page_write', true\), ''\) = 'on'/);
  assert.match(migration, /SELECT project_id INTO NEW\.project_id\s+FROM public\.page_schemas/);
  assert.match(migration, /WHERE id = \(v_new->>'schema_id'\)::uuid/);
  assert.doesNotMatch(migration, /NEW\.type::text|NEW\.schema_id|NEW\.source_product_id/);
  assert.ok(migration.indexOf('SELECT project_id INTO NEW.project_id') < migration.indexOf("public.has_tenant_permission(NEW.tenant_id"));
  assert.ok(MIGRATION_ORDER_CORE.indexOf('202612300004_aggregate_project_scope.sql') < MIGRATION_ORDER_CORE.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'));
  assert.equal(MIGRATION_ORDER_CORE.at(-1), '202610120001_repair_catalogue_product_aggregate_rpcs.sql');
});

test('ordinary pages and product UUID authorization preserve project identity', () => {
  assert.match(schemaRoutes, /typeof schema\.project_id === 'string' && schema\.project_id \? \{ project_id: schema\.project_id \} : \{\}/);
  assert.match(productRoutes, /\.eq\('integration_id', productId\)/);
  assert.doesNotMatch(productRoutes, /\.eq\('id', productId\)/);
});

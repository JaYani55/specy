import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectContentAssignmentError } from '../api/lib/projectContentError.ts';

test('form assignment errors expose safe actionable categories instead of a generic PostgREST fallback', () => {
  const permission = projectContentAssignmentError({ code: '42501', message: 'forms.write is required', details: 'private-detail' });
  assert.equal(permission.status, 403);
  assert.equal(permission.code, 'content_assignment_permission_required');
  assert.match(permission.message, /forms\.write/);
  assert.doesNotMatch(permission.message, /private-detail/);

  const concurrent = projectContentAssignmentError({ code: '55P03', message: 'content changed concurrently' });
  assert.equal(concurrent.status, 409);
  assert.equal(concurrent.code, 'content_assignment_concurrent_update');
  assert.match(concurrent.message, /neu/);

  const missingMigration = projectContentAssignmentError({
    code: 'PGRST202',
    message: 'Could not find the function in the schema cache',
  });
  assert.equal(missingMigration.status, 503);
  assert.equal(missingMigration.code, 'content_assignment_migration_required');
  assert.match(missingMigration.message, /202612280004/);
});

test('record-field trigger errors identify the required scope-trigger migration', () => {
  const error = projectContentAssignmentError({
    code: '42703',
    message: 'record "new" has no field "source_product_id"',
  });
  assert.equal(error.status, 503);
  assert.equal(error.code, 'content_assignment_migration_required');
  assert.match(error.message, /202612280005/);
  assert.doesNotMatch(error.message, /source_product_id/);
});

test('shared scope trigger reads table-specific fields through jsonb', () => {
  const sql = readFileSync('migrations/202612290002_fix_content_assignment_record_types.sql', 'utf8');
  assert.match(sql, /v_new := to_jsonb\(NEW\)/);
  assert.match(sql, /v_old := to_jsonb\(OLD\)/);
  assert.match(sql, /v_new->>'source_product_id'/);
  assert.match(sql, /v_new->>'schema_id'/);
  assert.match(sql, /v_new->>'type'/);
  assert.doesNotMatch(sql, /NEW\.(?:source_product_id|schema_id|type)\b/);
  assert.doesNotMatch(sql, /OLD\.(?:source_product_id|schema_id|type)\b/);
  assert.match(sql, /product\.id = \(v_new->>'source_product_id'\)::integer/);
  assert.doesNotMatch(sql, /source_product_id'\)::uuid/);
  assert.match(sql, /to_jsonb\(v_row\)->>'source_product_id'/);
  assert.doesNotMatch(sql, /v_row\.source_product_id/);
});

test('current record-type and dependency failures identify the corrective migration and atomic confirmation', () => {
  const wrongType = projectContentAssignmentError({
    code: '22P02', message: 'invalid input syntax for type uuid: "2"',
  });
  assert.equal(wrongType.status, 503);
  assert.equal(wrongType.code, 'content_assignment_migration_required');
  assert.match(wrongType.message, /202612290002/);
  assert.doesNotMatch(wrongType.message, /"2"/);

  const batchRecord = projectContentAssignmentError({
    code: '42703', message: 'record "v_row" has no field "source_product_id"',
  });
  assert.equal(batchRecord.status, 503);
  assert.match(batchRecord.message, /202612290002/);

  const scope = projectContentAssignmentError({
    code: '23503', message: 'content assignment produced incompatible page/schema references',
  });
  assert.equal(scope.status, 409);
  assert.equal(scope.code, 'content_assignment_scope_conflict');
  assert.match(scope.message, /Bestätige die abhängigen Produktaggregate\/Seiten/);
});

test('registration pair and legacy guard errors are explicit and do not leak raw database details', () => {
  const duplicate = projectContentAssignmentError({
    code: '23514',
    message: 'registration link and form must not be selected together',
  });
  assert.equal(duplicate.code, 'content_assignment_duplicate_registration');
  assert.match(duplicate.message, /nur einen der beiden Einträge/);

  const legacy = projectContentAssignmentError({
    code: '23514',
    message: 'registration forms remain workspace-shared',
  });
  assert.equal(legacy.code, 'content_assignment_migration_required');

  const unknown = projectContentAssignmentError({ code: 'XX000', message: 'sensitive SQL detail' });
  assert.equal(unknown.code, 'content_assignment_failed');
  assert.doesNotMatch(unknown.message, /sensitive SQL detail/);
});

test('confirmed schema dependencies expand atomically in the canonical RPC', () => {
  // Cross-file wiring contract: the API forwards explicit consent and the SQL
  // RPC performs the dependent aggregate/page moves in the same transaction.
  const api = readFileSync('api/lib/projectContent.ts', 'utf8');
  const sql = readFileSync('migrations/202612290002_fix_content_assignment_record_types.sql', 'utf8');
  assert.match(api, /includeDependencies: true/);
  assert.match(sql, /v_item ->> 'includeDependencies'/);
  assert.match(sql, /v_dependency_total > 250/);
  assert.match(sql, /schema has pages owned by another project/);
  assert.match(sql, /assign_product_aggregate_project\(/);
  assert.match(sql, /'dependentPages', v_dependent_pages/);
});

test('registration inventory and topology projections exclude token and schema columns', () => {
  const source = readFileSync('api/lib/projectContent.ts', 'utf8');
  const select = source.match(/const REGISTRATION_LINK_SELECT =\s*'([^']+)'/)?.[1] ?? '';
  assert.match(select, /registration_form_id/);
  assert.match(select, /project_id/);
  assert.doesNotMatch(select, /token_raw|token_hash|schema|tenant_roles/);
  assert.match(source, /listAssignedProjectContentForTopology/);
  assert.match(source, /\.not\('project_id', 'is', null\)/);
});

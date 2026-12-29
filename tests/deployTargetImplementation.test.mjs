import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// Cross-file wiring contracts that need generated artifacts and cannot be
// proven by the pure engine tests alone (DT-1, BIPS export, and state taxonomy).
const read = (path) => readFileSync(path, 'utf8');

test('deployment-state taxonomy includes the new migration, alias, and Workflow purpose', () => {
  const helpers = read('scripts/lib/deployment-state.mjs');
  assert.match(helpers, /'deploy_targets'/);
  const taxonomy = read('specs/platform/unified-setup-tui.md');
  assert.match(taxonomy, /202612290001_trusted_worker_deploy\.sql/);
  assert.doesNotMatch(taxonomy, /046_deploy_account_status\.sql/);
  assert.match(taxonomy, /pluracon-workers/);
  assert.match(taxonomy, /durable-execution-runner/);
});

test('generated Workflow export and Wrangler wiring are present', () => {
  const workflowExport = read('api/plugin-workflows.ts');
  assert.match(workflowExport, /PluraconDeploymentWorkflow/);
  assert.match(workflowExport, /pluraconWorkersWorkflow\.ts/);
  const wrangler = read('wrangler.jsonc');
  assert.match(wrangler, /"workflows"/);
  assert.match(wrangler, /DURABLE_EXECUTION_RUNNER/);
  assert.match(wrangler, /PluraconDeploymentWorkflow/);
  assert.match(wrangler, /DEPLOY_EXECUTION_QUEUE/);
  assert.match(wrangler, /--core--deploy-executions/);
});

test('Core implementation files contain no commercial target or policy constants', () => {
  const files = [
    'api/lib/deployExecutionEngine.ts',
    'api/lib/deployExecutionStore.ts',
    'api/lib/deployExecutionDispatcher.ts',
    'api/lib/deployCompilation.ts',
    'api/lib/deployArchiveStream.ts',
    'api/lib/deployTargetHooks.ts',
    'api/routes/deployExecutions.ts',
  ];
  for (const file of files) {
    const content = read(file);
    assert.doesNotMatch(content, /pluracon-workers|support-customer-v1|super-admin-hash-review-v1/, file);
  }
});

test('execution migration has no requested state and confirmation requires checkpoint evidence', () => {
  const sql = read('migrations/202612290001_trusted_worker_deploy.sql');
  assert.match(sql, /status IN \('awaiting_approval','deploying','succeeded','failed','rejected','cancelled','reconciliation_required'\)/);
  assert.doesNotMatch(sql, /status IN \('requested'/);
  assert.match(sql, /Checkpoint evidence does not match the confirmation/);
  assert.match(sql, /register_deploy_target_alias/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public.project_execution_checkpoints/);
  assert.match(sql, /lease_expires_at/);
  assert.match(sql, /touch_deploy_outbox_lease/);
  assert.match(sql, /status IN \('published','processing'\) AND lease_expires_at IS NOT NULL AND lease_expires_at <= now\(\)/);
});

test('provider uses the existing Supabase support role without a commercial status migration', () => {
  const target = read('plugins/pluradash/api/deploy/pluraconWorkersTarget.ts');
  assert.match(target, /from\('roles'\)/);
  assert.match(target, /from\('user_roles'\)/);
  assert.match(target, /name: 'user_roles', contains: 'support'/);
  assert.doesNotMatch(target, /claims\.support|get_deploy_account_status|deploy_account_status/);
  assert.equal(existsSync('plugins/pluradash/migrations/046_deploy_account_status.sql'), false);
  assert.equal(existsSync('plugins/pluradash/migrations/down/046_deploy_account_status.sql'), false);
  const manifest = read('plugins/pluradash/plugin.json');
  assert.doesNotMatch(manifest, /046_deploy_account_status\.sql/);
  assert.match(manifest, /DURABLE_EXECUTION_RUNNER/);
  assert.match(manifest, /PluraconDeploymentWorkflow/);
});

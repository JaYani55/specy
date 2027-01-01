/**
 * Static contract tests for the super-admin approval surface:
 * the cross-project awaiting queue is a generic Core control-plane route
 * (super-admin gate, no provider branches) and the plugin pluracon-workers
 * approval screen consumes it with hash-bound approve/reject only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('core exposes the cross-project awaiting-approval queue behind the reviewer gate', async () => {
  const source = await readFile('api/routes/deployExecutions.ts', 'utf8');
  assert.match(source, /deploy-executions\/awaiting-approval/);
  const routeIndex = source.indexOf('/deploy-executions/awaiting-approval');
  const reviewIndex = source.indexOf('/deploy-executions/:executionId/review/:artifactKind');
  assert.ok(routeIndex > 0 && reviewIndex > routeIndex, 'the static queue route must be registered before parameterized reviewer routes');
  const block = source.slice(routeIndex, reviewIndex);
  assert.match(block, /authorizeReviewer\(c\)/, 'the queue is reviewer-gated (root console super-admin)');
  assert.match(block, /targetKey/, 'the queue supports the deploy-path filter');
  // Generic control plane: no provider/vendor decision logic in the queue route.
  assert.doesNotMatch(block, /pluracon|cloudflare|worker/i);
});

test('the store lists awaiting approvals with a safe project label join', async () => {
  const store = await readFile('api/lib/deployExecutionStore.ts', 'utf8');
  assert.match(store, /listAwaitingApprovalExecutions/);
  const block = store.slice(store.indexOf('listAwaitingApprovalExecutions'));
  assert.match(block, /status', 'awaiting_approval'/);
  assert.match(block, /projectLabel/, 'rows carry the safe project label');
  assert.doesNotMatch(block, /token|secret|api_key/i, 'no secrets in the review queue projection');
});

test('the pluracon-workers approval screen is super-admin scoped and hash-bound', async () => {
  const page = await readFile('plugins/pluradash/src/pages/admin/DeployApprovalsPage.tsx', 'utf8');
  assert.match(page, /pluracon-workers/, 'actions target the pluracon-workers deploy path');
  assert.match(page, /reviewedSourceHash|sourceHash/, 'the approve interaction carries reviewed hashes');
  assert.match(page, /reject/i, 'a reject action exists');
});

test('the plugin registers the approval screen and sidebar behind super-admin', async () => {
  const entry = await readFile('plugins/pluradash/src/index.tsx', 'utf8');
  assert.match(entry, /deploy-approvals/);
  const routeBlock = entry.slice(entry.indexOf('/admin/deploy-approvals') - 200, entry.indexOf('/admin/deploy-approvals') + 200);
  assert.match(routeBlock, /requiredRole: 'super-admin'/);
  const sidebarBlock = entry.slice(entry.indexOf('deploy-approvals', entry.indexOf('sidebarItems')), entry.indexOf('deploy-approvals', entry.indexOf('sidebarItems')) + 300);
  assert.match(sidebarBlock, /requiredRole: 'super-admin'/);
});

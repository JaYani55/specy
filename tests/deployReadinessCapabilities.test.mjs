import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const routes = await readFile('api/routes/deployExecutions.ts', 'utf8');

test('super-admin read bypass preserves evaluated project capabilities', () => {
  // Wiring contract: bypassing the read capability check must not erase the
  // capabilities consumed by provider-specific readiness evaluators.
  assert.match(routes, /const capabilities = await getProjectCapabilities\(c\.env, auth, project\.tenant_id, project\.id\);/);
  assert.match(routes, /return \{ auth, project, capabilities \};/);
  assert.doesNotMatch(routes, /return \{ auth, project, capabilities: undefined \};/);
});

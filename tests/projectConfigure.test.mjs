import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('current-workspace project listing uses the existing authorized project service', () => {
  const source = readFileSync('api/routes/projects.ts', 'utf8');
  const start = source.indexOf("projects.get('/projects',");
  const end = source.indexOf("projects.get('/projects/:projectId'", start);
  assert.ok(start >= 0 && end > start, 'GET /api/projects must be registered before the project-ID route');
  const route = source.slice(start, end);
  assert.match(route, /requireAuthSession\(c\)/);
  assert.match(route, /auth\.tenantId/);
  assert.match(route, /listProjects\(c\.env, auth, auth\.tenantId/);
  assert.doesNotMatch(route, /createSupabaseAdminClient|c\.req\.param\('tenantId'\)/);
});

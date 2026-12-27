import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { collectPluginDependencies, selectMissingPluginDependencies } from '../scripts/lib/plugin-dependencies.mjs';

test('plugin dependency collection merges install state and current workspace manifests', () => {
  const result = collectPluginDependencies(
    { pluradash: { '@octokit/rest': '^21.1.1' } },
    [
      {
        manifest: {
          required_npm_dependencies: {
            '@octokit/rest': '^21.1.1',
            '@xyflow/react': '12.12.1',
          },
        },
      },
    ],
  );
  assert.deepEqual(result, {
    '@octokit/rest': '^21.1.1',
    '@xyflow/react': '12.12.1',
  });
});

test('current manifest versions win over stale generated install state', () => {
  const result = collectPluginDependencies(
    { pluradash: { '@xyflow/react': '12.0.0' } },
    [{ manifest: { required_npm_dependencies: { '@xyflow/react': '12.12.1' } } }],
  );
  assert.equal(result['@xyflow/react'], '12.12.1');
});

test('only missing plugin packages are installed; Core-provided packages are skipped', () => {
  const missing = selectMissingPluginDependencies(
    { '@octokit/rest': '^21.1.1', '@xyflow/react': '12.12.1' },
    (name) => name === '@octokit/rest',
  );
  assert.deepEqual(missing, [['@xyflow/react', '12.12.1']]);
});

// Wiring contract: plugin installs must not re-resolve Core's locked dependency
// tree; --no-save keeps plugin packages out of Core's manifest and lockfile.
test('plugin install paths preserve the Core lockfile', () => {
  for (const file of ['scripts/ensure-registry.mjs', 'scripts/install-plugins.mjs']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /--no-package-lock/, file);
    assert.match(source, /--no-save/, file);
  }
});

test('invalid dependency containers and entries are ignored without aborting registry builds', () => {
  const result = collectPluginDependencies(
    { broken: null, alsoBroken: [] },
    [
      null,
      { manifest: { required_npm_dependencies: [] } },
      { manifest: { required_npm_dependencies: { valid: '1.0.0', invalid: null, '': '2.0.0' } } },
    ],
  );
  assert.deepEqual(result, { valid: '1.0.0' });
});

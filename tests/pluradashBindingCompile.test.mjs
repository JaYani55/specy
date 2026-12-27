import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertTargetManifest,
  assertUserCompilerPathsUnmodified,
  compilerPatterns,
  filterCompilerPaths,
  filterPathMap,
  isCompilerPath,
  metadataFromCompiled,
  metadataFromTree,
  overlayCompiledChanges,
  readBindingsManifestFromBlobs,
  receiptSelfHash,
  savePathProtection,
} from '../plugins/pluradash/api/sync/bindingCompileUtils.ts';
import { canonicalJson, sha256Hex } from '../api/lib/bindingValidation.ts';

const target = {
  id: 'target-1',
  tenant_id: 'tenant-1',
  project_key: 'project-1',
  project_id: 'project-1',
  deploy_target_key: 'pluradash.github_app',
  target_config: { compilerOwnedPaths: ['wrangler.jsonc', 'package.json', '.specy/generated/**'] },
  is_default: true,
  status: 'ready',
  last_deployed_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const manifest = {
  version: 1,
  bindings: { APP_DB: { kind: 'sql', providerKey: 'pluradash.cf_d1' } },
};

const receipt = {
  version: 2,
  compilerVersion: 2,
  targetKey: 'pluradash.github_app',
  tenantId: 'tenant-1',
  projectKey: 'project-1',
  projectId: 'project-1',
  baselineHash: 'a'.repeat(64),
  packageBaselineHash: 'b'.repeat(64),
  bindings: [],
  receiptHash: 'c'.repeat(64),
};

const compiled = {
  receipt,
  generatedFiles: {
    '.specy/generated/runtime.ts': 'export {};\n',
    '.specy/generated/compilation-receipt.json': `${JSON.stringify(receipt)}\n`,
    'package.json': '{"private":true}\n',
  },
  wranglerConfig: { name: 'app', d1_databases: [{ binding: 'APP_DB', database_id: 'db-1' }] },
  packageJson: { private: true },
  ciEnvVars: {},
  compilerOwnedPaths: ['wrangler.jsonc', 'package.json', '.specy/generated/**', '.specy/generated/compilation-receipt.json', '.specy/generated/runtime.ts'],
};

test('compiler path matching covers exact files and recursive generated paths only', () => {
  const patterns = compilerPatterns(target);
  assert.equal(isCompilerPath('wrangler.jsonc', patterns), true);
  assert.equal(isCompilerPath('package.json', patterns), true);
  assert.equal(isCompilerPath('.specy/generated/runtime.ts', patterns), true);
  assert.equal(isCompilerPath('.specy/generated/bindings/APP_DB.ts', patterns), true);
  assert.equal(isCompilerPath('src/index.ts', patterns), false);
  assert.equal(isCompilerPath('specy.bindings.json', patterns), false);
  assert.deepEqual(
    filterCompilerPaths([{ path: 'src/index.ts' }, { path: 'wrangler.jsonc' }, { path: '.specy/generated/runtime.ts' }], patterns).map((file) => file.path),
    ['src/index.ts'],
  );
  const filtered = filterPathMap(new Map([['src/index.ts', 1], ['wrangler.jsonc', 2]]), patterns);
  assert.deepEqual([...filtered.keys()], ['src/index.ts']);
});

test('save protection applies only to ready opt-ins and never to legacy repositories', () => {
  const patterns = compilerPatterns(target);
  assert.equal(savePathProtection(null, 'wrangler.jsonc', patterns), null);
  assert.equal(savePathProtection({ ...target, status: 'pending' }, 'wrangler.jsonc', patterns), null);
  assert.equal(savePathProtection(target, 'wrangler.jsonc', patterns), 'compiler_path_protected');
  assert.equal(savePathProtection(target, 'src/index.ts', patterns), null);
  assert.equal(savePathProtection(null, 'specy.bindings.json', patterns), 'binding_target_required');
  assert.equal(savePathProtection({ ...target, status: 'pending' }, 'specy.bindings.json', patterns), 'binding_target_required');
  assert.equal(savePathProtection(target, 'specy.bindings.json', patterns), null);
});

test('manifest parsing and opt-in rules fail closed', () => {
  const blobs = [{ path: 'specy.bindings.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) }];
  assert.deepEqual(readBindingsManifestFromBlobs(blobs), manifest);
  assert.equal(readBindingsManifestFromBlobs([]), null);
  assert.throws(() => readBindingsManifestFromBlobs([{ path: 'specy.bindings.json', bytes: new TextEncoder().encode('{bad') }]), (error) => error.code === 'binding_manifest_invalid');
  assert.doesNotThrow(() => assertTargetManifest(null, null));
  assert.doesNotThrow(() => assertTargetManifest(target, manifest));
  assert.throws(() => assertTargetManifest(null, manifest), (error) => error.code === 'binding_target_required');
  assert.throws(() => assertTargetManifest(target, null), (error) => error.code === 'binding_manifest_missing');
  assert.throws(() => assertTargetManifest({ ...target, status: 'pending' }, manifest), (error) => error.code === 'deploy_target_not_ready');
});

test('stale user trees cannot modify compiler-owned files relative to base or compiled output', async () => {
  const workspaceManifest = {
    files: [
      { path: 'wrangler.jsonc', blobSha: 'base-sha' },
      { path: '.specy/generated/runtime.ts', blobSha: 'compiled-sha' },
      { path: 'src/index.ts', blobSha: 'user-sha' },
    ],
    compiler: { outputHashes: { '.specy/generated/runtime.ts': 'compiled-sha' } },
  };
  const baseSnapshot = { files: new Map([['wrangler.jsonc', { sha: 'base-sha' }]]) };
  await assert.doesNotReject(assertUserCompilerPathsUnmodified(workspaceManifest, baseSnapshot, compilerPatterns(target)));
  workspaceManifest.files[0].blobSha = 'tampered-sha';
  await assert.rejects(
    assertUserCompilerPathsUnmodified(workspaceManifest, baseSnapshot, compilerPatterns(target)),
    (error) => error.code === 'compiler-path-modified',
  );
});

test('compiled overlay removes residual compiler edits and deterministically replaces outputs', () => {
  const changes = {
    addedModified: [
      { path: 'src/index.ts', content: 'export const ok = true;' },
      { path: 'wrangler.jsonc', content: '{"d1_databases":[{"binding":"EVIL"}]}' },
      { path: '.specy/generated/runtime.ts', content: 'tampered' },
    ],
    deleted: ['wrangler.jsonc', 'src/old.ts'],
  };
  const first = overlayCompiledChanges(changes, compiled, compilerPatterns(target));
  const second = overlayCompiledChanges(changes, compiled, compilerPatterns(target));
  assert.deepEqual(first, second);
  assert.equal(first.deleted.includes('wrangler.jsonc'), false);
  assert.deepEqual(first.deleted, ['src/old.ts']);
  assert.equal(first.addedModified.find((file) => file.path === 'src/index.ts').content, 'export const ok = true;');
  assert.equal(first.addedModified.find((file) => file.path === 'wrangler.jsonc').content.includes('db-1'), true);
  assert.equal(first.addedModified.find((file) => file.path === '.specy/generated/runtime.ts').content, 'export {};\n');
});

test('compiled metadata hashes every output and preserves the receipt', async () => {
  const metadata = await metadataFromCompiled(compiled);
  assert.equal(metadata.receipt, receipt);
  assert.equal(metadata.outputHashes['wrangler.jsonc'].length, 40);
  assert.equal(metadata.outputHashes['.specy/generated/runtime.ts'].length, 40);
  assert.equal(metadata.outputHashes['package.json'].length, 40);
  assert.deepEqual(metadata.compilerOwnedPaths, compiled.compilerOwnedPaths);
});

test('tree metadata reads valid receipts and rejects missing or invalid receipts', async () => {
  const octokit = {
    rest: {
      git: {
        getBlob: async () => ({
          data: { content: Buffer.from(JSON.stringify(receipt)).toString('base64') },
        }),
      },
    },
  };
  const tree = {
    files: new Map([
      ['.specy/generated/compilation-receipt.json', { sha: 'receipt-sha' }],
      ['wrangler.jsonc', { sha: 'wrangler-sha' }],
      ['src/index.ts', { sha: 'user-sha' }],
    ]),
  };
  const metadata = await metadataFromTree(octokit, { repoFullName: 'acme/portal' }, tree, compilerPatterns(target));
  assert.equal(metadata.receipt.receiptHash, receipt.receiptHash);
  assert.equal(metadata.outputHashes['wrangler.jsonc'], 'wrangler-sha');
  assert.equal(metadata.outputHashes['src/index.ts'], undefined);
  assert.equal(await metadataFromTree(octokit, { repoFullName: 'acme/portal' }, { files: new Map() }, compilerPatterns(target)), undefined);

  const invalidOctokit = {
    rest: {
      git: {
        getBlob: async () => ({
          data: { content: Buffer.from('{"version":2}').toString('base64') },
        }),
      },
    },
  };
  await assert.rejects(
    metadataFromTree(invalidOctokit, { repoFullName: 'acme/portal' }, tree, compilerPatterns(target)),
    (error) => error.code === 'stale-bindings',
  );
});

test('receipt self hash covers the receipt base but not the hash field itself', async () => {
  const { receiptHash, ...base } = receipt;
  assert.equal(await receiptSelfHash(receipt), await sha256Hex(canonicalJson(base)));
  assert.notEqual(await receiptSelfHash(receipt), receiptHash);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSignedWorkerMediaFileUrl,
  verifySignedWorkerMediaFileUrl,
} from '../api/lib/mediaSignature.ts';
import { asStorageMountLabel } from '../api/lib/tenantStorageHooks.ts';

const env = { SECRETS_ENCRYPTION_KEY: 'test-signing-key-that-is-long-enough' };

test('media signatures are mount-scoped and legacy signatures stay default-only', async () => {
  const url = await buildSignedWorkerMediaFileUrl(env, 'https://cms.test/base', 'tenant/one/file.txt', 'mount-a');
  const signature = new URL(url).searchParams.get('sig');
  assert.equal(await verifySignedWorkerMediaFileUrl(env, 'tenant/one/file.txt', signature, 'mount-a'), true);
  assert.equal(await verifySignedWorkerMediaFileUrl(env, 'tenant/one/file.txt', signature, 'mount-b'), false);
  assert.equal(await verifySignedWorkerMediaFileUrl(env, 'tenant/one/file.txt', signature, 'mount-a', true), true);

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SECRETS_ENCRYPTION_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const legacySignature = Buffer.from(await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode('media:tenant/one/file.txt'),
  )).toString('base64url');
  assert.equal(await verifySignedWorkerMediaFileUrl(env, 'tenant/one/file.txt', legacySignature, 'primary', true), true);
  assert.equal(await verifySignedWorkerMediaFileUrl(env, 'tenant/one/file.txt', legacySignature, 'mount-b'), false);
});

test('mount label projection allowlists safe display fields', () => {
  const label = asStorageMountLabel({
    kind: 'edge-cloud',
    label: 'Edge-Cloud: assets',
    projectId: 'project-1',
    projectName: 'Portal',
    bucketName: 'assets',
    authorization: 'secret',
    config: { token: 'secret' },
  });
  assert.deepEqual(label, {
    kind: 'edge-cloud',
    label: 'Edge-Cloud: assets',
    projectId: 'project-1',
    projectName: 'Portal',
    bucketName: 'assets',
  });
  assert.equal(JSON.stringify(label).includes('secret'), false);
});

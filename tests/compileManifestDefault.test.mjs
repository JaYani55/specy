import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultBindingsManifest } from '../api/lib/bindingsManifest.ts';

test('omitted compile manifest defaults to current non-detached project bindings', () => {
  const manifest = defaultBindingsManifest([
    { handle: 'APP_DB', kind: 'sql', provider_key: 'pluradash.cf_d1', status: 'ready' },
    { handle: 'OLD_DB', kind: 'sql', provider_key: 'pluradash.cf_d1', status: 'detached' },
  ]);
  assert.deepEqual(manifest, {
    version: 1,
    bindings: { APP_DB: { kind: 'sql', providerKey: 'pluradash.cf_d1' } },
  });
  assert.equal('OLD_DB' in manifest.bindings, false);
});

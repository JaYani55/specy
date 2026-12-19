import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicObjectReadable } from '../api/lib/objectVisibility.ts';

describe('Object anonymous detail URL visibility contract', () => {
  it('marks an Object public only when all REST visibility gates permit anonymous reads', () => {
    assert.equal(isPublicObjectReadable({ status: 'published', api_enabled: true, requires_auth: false }), true);
    assert.equal(isPublicObjectReadable({ status: 'archived', api_enabled: true, requires_auth: false }), false);
    assert.equal(isPublicObjectReadable({ status: 'published', api_enabled: false, requires_auth: false }), false);
    assert.equal(isPublicObjectReadable({ status: 'published', api_enabled: true, requires_auth: true }), false);
    assert.equal(isPublicObjectReadable({ status: 'published', api_enabled: null, requires_auth: false }), false);
  });
});

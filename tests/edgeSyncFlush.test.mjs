import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { flushSecretMatches } = await import('../api/lib/queueEvents.ts');

describe('edge-sync flush secret comparison (plan §8.2 W-3)', () => {
  const SECRET = 'a'.repeat(64); // 32-byte hex from the setup wizard

  test('accepts the exact expected secret', () => {
    assert.equal(flushSecretMatches(SECRET, SECRET), true);
  });

  test('rejects wrong secret', () => {
    assert.equal(flushSecretMatches('b'.repeat(64), SECRET), false);
  });

  test('rejects empty presented value', () => {
    assert.equal(flushSecretMatches('', SECRET), false);
  });

  test('rejects empty expected value (unconfigured flush stays locked)', () => {
    assert.equal(flushSecretMatches(SECRET, ''), false);
  });

  test('rejects prefix/suffix overhang (length mismatch short-circuits)', () => {
    assert.equal(flushSecretMatches(SECRET + 'x', SECRET), false);
    assert.equal(flushSecretMatches(SECRET.slice(0, 63), SECRET), false);
  });

  test('rejects secrets that differ in a single character', () => {
    const tampered = SECRET.slice(0, 32) + 'b' + SECRET.slice(33);
    assert.equal(flushSecretMatches(tampered, SECRET), false);
  });

  test('rejects non-hex garbage of the same length', () => {
    assert.equal(flushSecretMatches('x'.repeat(64), SECRET), false);
  });
});

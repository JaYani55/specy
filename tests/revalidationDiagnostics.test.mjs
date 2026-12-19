import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRevalidationDiagnostic } from '../api/lib/revalidationDiagnostics.ts';

describe('revalidation diagnostics', () => {
  it('redacts configured secrets and bearer tokens from upstream errors', () => {
    const message = '401 for secret=top-secret Authorization: Bearer eyJhbGciOi.example-token';
    const sanitized = sanitizeRevalidationDiagnostic(message, 'top-secret');
    assert.equal(sanitized.includes('top-secret'), false);
    assert.equal(sanitized.includes('example-token'), false);
    assert.match(sanitized, /\[redacted\]/);
  });

  it('redacts encoded secrets and bounds diagnostic response size', () => {
    const encodedSecret = encodeURIComponent('secret value/with+symbols');
    const sanitized = sanitizeRevalidationDiagnostic(`${encodedSecret} ${'x'.repeat(5000)}`, 'secret value/with+symbols');
    assert.equal(sanitized.includes(encodedSecret), false);
    assert.ok(sanitized.length <= 1500);
  });
});

/**
 * Unit tests for the public schema resolver (api/lib/schemaLookup.ts) used by
 * the delivery endpoints (/spec, /spec.txt, /manifest, /pages).
 *
 * Regression guard: since 202609300001 the human slug is only tenant-unique
 * while public delivery addresses schemas by the globally unique api_slug.
 * Schemas created from templates (e.g. a workspace copy of 'blog') get a UUID
 * api_slug, so a frontend addressing `/api/schemas/blog/...` 404s even though
 * the console resolves the schema by (tenant, slug). The resolver must keep
 * api_slug authoritative, fall back to the global human slug for seeded
 * default schemas, and return a diagnostic hint (never another tenant's
 * api_slug) when only workspace-owned same-slug rows exist.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePublicSchema, schemaNotFoundMessage } from '../api/lib/schemaLookup.ts';

/**
 * Minimal thenable PostgREST chain fake: each awaited (or maybeSingle'd)
 * query consumes the next canned response.
 */
const fakeClient = (responses) => {
  let queries = 0;
  const makeChain = () => {
    const consume = () => responses[queries++] ?? { data: null, error: null, count: 0 };
    const chain = {
      select: () => chain,
      eq: () => chain,
      is: () => chain,
      not: () => chain,
      maybeSingle: async () => consume(),
      then: (resolve, reject) => Promise.resolve(consume()).then(resolve, reject),
    };
    return chain;
  };
  return {
    from: () => makeChain(),
    get queryCount() { return queries; },
  };
};

test('api_slug match wins and is authoritative', async () => {
  const row = { id: 'a', api_slug: 'blog', slug: 'blog', tenant_id: null };
  const client = fakeClient([
    { data: row, error: null },
    { data: null, error: null }, // would wrongly match global fallback
    { data: null, error: null, count: 0 },
  ]);
  const result = await resolvePublicSchema(client, 'blog', '*');
  assert.equal(result.schema, row);
  assert.equal(result.resolvedByHumanSlug, undefined);
  assert.equal(result.hint, undefined);
});

test('falls back to the global human slug when api_slug does not match', async () => {
  const row = { id: 'g', api_slug: 'legacy-blog', slug: 'blog', tenant_id: null, is_default: true };
  const client = fakeClient([
    { data: null, error: null },
    { data: row, error: null },
    { data: null, error: null, count: 0 },
  ]);
  const result = await resolvePublicSchema(client, 'blog', '*');
  assert.equal(result.schema, row);
  assert.equal(result.resolvedByHumanSlug, true);
});

test('no match with tenant-owned same-slug rows returns a hint without the api_slug', async () => {
  const client = fakeClient([
    { data: null, error: null },
    { data: null, error: null },
    { data: null, error: null, count: 2 },
  ]);
  const result = await resolvePublicSchema(client, 'blog', '*');
  assert.equal(result.schema, null);
  assert.match(result.hint ?? '', /API slug/i);
  assert.ok(!result.hint?.includes('uuid'));
});

test('no match without tenant-owned rows returns no hint', async () => {
  const client = fakeClient([
    { data: null, error: null },
    { data: null, error: null },
    { data: null, error: null, count: 0 },
  ]);
  const result = await resolvePublicSchema(client, 'blog', '*');
  assert.equal(result.schema, null);
  assert.equal(result.hint, undefined);
});

test('schemaNotFoundMessage embeds the hint', () => {
  assert.equal(schemaNotFoundMessage('blog'), 'Schema "blog" not found');
  assert.equal(
    schemaNotFoundMessage('blog', 'See the console.'),
    'Schema "blog" not found. See the console.',
  );
});

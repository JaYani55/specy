import assert from 'node:assert/strict';
import test from 'node:test';

import { whitelistContextAgainstSchema } from '../src/lib/runtimeSchema.ts';
import { RUNTIME_BLOCK_REGISTRY, getRuntimeBlock } from '../src/lib/runtimeBlocks.ts';
import { validateAgainstSchema } from '../src/lib/jsonSchemaValidate.ts';

// Explicit context whitelisting: only contracted fields survive — even when
// the developer passes a broad React state object.
test('context whitelisting drops every undeclared field, recursively', () => {
  const schema = {
    type: 'object',
    properties: {
      organizationId: { type: 'string' },
      memberCount: { type: 'integer' },
      metadata: {
        type: 'object',
        properties: {
          label: { type: 'string' },
        },
      },
      tags: {
        type: 'array',
        items: {
          type: 'object',
          properties: { name: { type: 'string' } },
        },
      },
    },
  };

  const whitelisted = whitelistContextAgainstSchema(
    {
      organizationId: 'org-1',
      memberCount: 5,
      // smuggled top-level fields — dropped
      jwt: 'secret',
      internalState: { password: 'x' },
      metadata: { label: 'ok', smuggled: 'dropped' },
      tags: [{ name: 'a', smuggled: 'dropped' }, 'primitive-kept'],
    },
    schema,
  );

  assert.deepEqual(whitelisted, {
    organizationId: 'org-1',
    memberCount: 5,
    metadata: { label: 'ok' },
    tags: [{ name: 'a' }, 'primitive-kept'],
  });
});

// Fail-closed: no schema (or no declared properties) → nothing is passed on.
test('whitelisting fails closed without a contract schema', () => {
  assert.deepEqual(whitelistContextAgainstSchema({ a: 1, b: 2 }, null), {});
  assert.deepEqual(whitelistContextAgainstSchema({ a: 1, b: 2 }, { type: 'object' }), {});
  assert.deepEqual(whitelistContextAgainstSchema('not-an-object', { type: 'object', properties: { a: {} } }), {});
});

// Block registry: every entry validates with the shared validator; unknown
// block types are not resolvable.
test('block registry entries are self-consistent and resolvable', () => {
  assert.ok(RUNTIME_BLOCK_REGISTRY.length >= 4);
  const types = RUNTIME_BLOCK_REGISTRY.map((block) => block.type);
  for (const expected of ['kpi_card', 'data_table', 'chart', 'schema_form']) {
    assert.ok(types.includes(expected), `missing block primitive: ${expected}`);
    assert.ok(getRuntimeBlock(expected));
  }
  assert.equal(getRuntimeBlock('raw_html'), null);

  // Valid props pass their own schema.
  assert.deepEqual(
    validateAgainstSchema(
      { label: 'Mitglieder', value: 42 },
      getRuntimeBlock('kpi_card').propsSchema,
    ),
    [],
  );
  // The registry schemas themselves reject smuggled props.
  assert.ok(
    validateAgainstSchema(
      { label: 'x', value: 1, script: 'alert(1)' },
      getRuntimeBlock('kpi_card').propsSchema,
    ).some((issue) => issue.message.includes('additional property')),
  );
  assert.ok(
    validateAgainstSchema(
      { title: 't', action_target: 'pluradash.wallet.summary', fields: [{ name: 'a', label: 'A', type: 'widget' }] },
      getRuntimeBlock('schema_form').propsSchema,
    ).some((issue) => issue.message.includes('enum') || issue.message.includes('expected')),
  );
});

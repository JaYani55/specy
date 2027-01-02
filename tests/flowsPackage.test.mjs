import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVENT_TYPE_CHARSET,
  FLOW_DECISION_EVENT_TYPE,
  FLOW_ID_PATTERN,
  STEP_ID_PATTERN,
  MAX_STEPS_PER_FLOW,
  MAX_FLOWS_PER_PROJECT,
  MAX_CONFIRMATION_TIMEOUT_MS,
  MAX_CONFIRMATION_EXTENSIONS,
  SpecyFlowError,
  SpecyFlowValidationError,
  SpecyFlowTimeoutError,
  SpecyFlowDeniedError,
  assertValidFlowId,
  assertValidStepId,
  assertValidEventType,
  parseWorkflowDuration,
  validateFlowDefinition,
  detectTriggerCycles,
  defineFlow,
  step,
  confirm,
  buildFlowInstanceId,
  parseFlowInstanceId,
  buildChildInstanceId,
  createSpecyPrimitives,
} from '../packages/flows/index.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Charset validation (D1)
// ─────────────────────────────────────────────────────────────────────────────

describe('event type charset (D1)', () => {
  test('accepts letters, digits, hyphens, underscores', () => {
    assert.ok(EVENT_TYPE_CHARSET.test('specy-flow-decision'));
    assert.ok(EVENT_TYPE_CHARSET.test('specy_flow_decision'));
    assert.ok(EVENT_TYPE_CHARSET.test('StripeWebhook2026'));
    assert.ok(EVENT_TYPE_CHARSET.test('a'));
    assert.ok(EVENT_TYPE_CHARSET.test('A1-b_C'));
  });

  test('rejects dots (workflow.invalid_event_type)', () => {
    assert.ok(!EVENT_TYPE_CHARSET.test('specy.flow.decision'));
    assert.throws(() => assertValidEventType('specy.flow.decision'), SpecyFlowValidationError);
  });

  test('rejects colons', () => {
    assert.ok(!EVENT_TYPE_CHARSET.test('flow:decision:step1'));
    assert.throws(() => assertValidEventType('flow:decision:step1'), SpecyFlowValidationError);
  });

  test('rejects spaces and special characters', () => {
    assert.ok(!EVENT_TYPE_CHARSET.test('my event'));
    assert.ok(!EVENT_TYPE_CHARSET.test('event@test'));
    assert.ok(!EVENT_TYPE_CHARSET.test('event#1'));
  });

  test('rejects empty and over-100-char types', () => {
    assert.ok(!EVENT_TYPE_CHARSET.test(''));
    assert.ok(!EVENT_TYPE_CHARSET.test('a'.repeat(101)));
    assert.ok(EVENT_TYPE_CHARSET.test('a'.repeat(100)));
  });

  test('FLOW_DECISION_EVENT_TYPE is charset-safe', () => {
    assert.ok(EVENT_TYPE_CHARSET.test(FLOW_DECISION_EVENT_TYPE));
    assert.equal(FLOW_DECISION_EVENT_TYPE, 'specy-flow-decision');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Flow ID / Step ID validation
// ─────────────────────────────────────────────────────────────────────────────

describe('flow ID validation', () => {
  test('accepts valid kebab-case IDs', () => {
    assert.ok(FLOW_ID_PATTERN.test('order-fulfillment'));
    assert.ok(FLOW_ID_PATTERN.test('a'));
    assert.ok(FLOW_ID_PATTERN.test('my-flow-2026'));
    assert.doesNotThrow(() => assertValidFlowId('order-fulfillment'));
  });

  test('rejects uppercase, underscores, leading digits', () => {
    assert.ok(!FLOW_ID_PATTERN.test('OrderFulfillment'));
    assert.ok(!FLOW_ID_PATTERN.test('order_fulfillment'));
    assert.ok(!FLOW_ID_PATTERN.test('2fast'));
    assert.ok(!FLOW_ID_PATTERN.test('-leading'));
    assert.throws(() => assertValidFlowId('Invalid_ID'), SpecyFlowValidationError);
  });

  test('rejects over-64-char IDs', () => {
    assert.ok(!FLOW_ID_PATTERN.test('a'.repeat(65)));
    assert.ok(FLOW_ID_PATTERN.test('a'.repeat(64)));
  });
});

describe('step ID validation', () => {
  test('accepts valid deterministic IDs', () => {
    assert.ok(STEP_ID_PATTERN.test('load-order'));
    assert.ok(STEP_ID_PATTERN.test('step-1'));
    assert.ok(STEP_ID_PATTERN.test('await-release'));
    assert.doesNotThrow(() => assertValidStepId('load-order'));
  });

  test('rejects non-deterministic patterns (uppercase, underscores, template literals)', () => {
    assert.ok(!STEP_ID_PATTERN.test('Step1')); // uppercase
    assert.ok(!STEP_ID_PATTERN.test('step_1')); // underscore
    assert.ok(!STEP_ID_PATTERN.test('step.${index}')); // template literal
    assert.ok(!STEP_ID_PATTERN.test('step-${Date.now()}')); // template literal
    assert.throws(() => assertValidStepId('Step${Date.now()}'), SpecyFlowValidationError);
    assert.throws(() => assertValidStepId('step_${index}'), SpecyFlowValidationError);
  });

  test('accepts date-like but stable string IDs (deterministic)', () => {
    // A hardcoded date string is deterministic (same every compile).
    // The compiler cannot and should not reject semantically-odd but stable IDs.
    assert.ok(STEP_ID_PATTERN.test('step-2026-01-15'));
    assert.ok(STEP_ID_PATTERN.test('step-1'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Duration parsing
// ─────────────────────────────────────────────────────────────────────────────

describe('parseWorkflowDuration', () => {
  test('parses all supported units', () => {
    assert.equal(parseWorkflowDuration('30 seconds'), 30_000);
    assert.equal(parseWorkflowDuration('5 minutes'), 300_000);
    assert.equal(parseWorkflowDuration('1 hour'), 3_600_000);
    assert.equal(parseWorkflowDuration('72 hours'), 259_200_000);
    assert.equal(parseWorkflowDuration('7 days'), 604_800_000);
    assert.equal(parseWorkflowDuration('1 day'), 86_400_000);
  });

  test('rejects invalid formats', () => {
    assert.throws(() => parseWorkflowDuration('72'), SpecyFlowValidationError);
    assert.throws(() => parseWorkflowDuration('soon'), SpecyFlowValidationError);
    assert.throws(() => parseWorkflowDuration('1 week'), SpecyFlowValidationError);
    assert.throws(() => parseWorkflowDuration(''), SpecyFlowValidationError);
  });

  test('max confirmation timeout is 7 days', () => {
    assert.equal(MAX_CONFIRMATION_TIMEOUT_MS, 7 * 24 * 60 * 60 * 1000);
    assert.ok(parseWorkflowDuration('7 days') <= MAX_CONFIRMATION_TIMEOUT_MS);
    assert.ok(parseWorkflowDuration('8 days') > MAX_CONFIRMATION_TIMEOUT_MS);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Flow definition validation
// ─────────────────────────────────────────────────────────────────────────────

const validFlow = {
  id: 'order-fulfillment',
  title: 'Bestellung abschließen',
  trigger: { kind: 'webhook', topic: 'order.paid' },
  steps: [
    { id: 'load-order', kind: 'specy.objects.read', config: { objectType: 'order', objectId: '${params.orderId}' } },
    { id: 'await-release', kind: 'specy.confirm', config: { title: 'Freigeben?', roles: ['support'], timeout: '72 hours', onTimeout: 'fail' } },
  ],
};

describe('validateFlowDefinition', () => {
  test('accepts a valid flow', () => {
    assert.doesNotThrow(() => validateFlowDefinition(validFlow));
  });

  test('rejects empty steps', () => {
    assert.throws(
      () => validateFlowDefinition({ ...validFlow, steps: [] }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'empty_flow',
    );
  });

  test('rejects too many steps', () => {
    const manySteps = Array.from({ length: MAX_STEPS_PER_FLOW + 1 }, (_, i) => ({
      id: `step-${i}`,
      kind: 'custom',
      config: {},
    }));
    assert.throws(
      () => validateFlowDefinition({ ...validFlow, steps: manySteps }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'too_many_steps',
    );
  });

  test('rejects duplicate step IDs', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'load', kind: 'custom', config: {} },
          { id: 'load', kind: 'custom', config: {} },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'duplicate_step_id',
    );
  });

  test('rejects invalid confirm config (missing roles)', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: [], timeout: '1 hour', onTimeout: 'fail' } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_confirm_config',
    );
  });

  test('rejects confirm timeout over 7 days', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '30 days', onTimeout: 'fail' } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'confirmation_timeout_too_long',
    );
  });

  test('rejects invalid onTimeout value', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '1 hour', onTimeout: ' escalate' } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_on_timeout',
    );
  });

  test('accepts onTimeout extend with valid maxExtensions', () => {
    assert.doesNotThrow(() => validateFlowDefinition({
      ...validFlow,
      steps: [
        { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions: 4 } },
      ],
    }));
  });

  test('rejects onTimeout extend without maxExtensions', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend' } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_max_extensions',
    );
  });

  test('rejects onTimeout extend with non-integer or < 1 maxExtensions', () => {
    for (const maxExtensions of [0, -1, 2.5, '4', null]) {
      assert.throws(
        () => validateFlowDefinition({
          ...validFlow,
          steps: [
            { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions } },
          ],
        }),
        (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_max_extensions',
      );
    }
  });

  test('rejects onTimeout extend with maxExtensions over cap', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'confirm-1', kind: 'specy.confirm', config: { title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions: MAX_CONFIRMATION_EXTENSIONS + 1 } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'max_extensions_too_high',
    );
  });

  test('rejects self-triggering flow', () => {
    assert.throws(
      () => validateFlowDefinition({
        ...validFlow,
        steps: [
          { id: 'trigger-self', kind: 'specy.flows.trigger', config: { flowId: 'order-fulfillment' } },
        ],
      }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'self_trigger_cycle',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Cycle detection (D3)
// ─────────────────────────────────────────────────────────────────────────────

describe('detectTriggerCycles (D3)', () => {
  const makeFlow = (id, triggers = []) => ({
    id,
    title: id,
    trigger: { kind: 'manual' },
    steps: triggers.map((target, i) => ({
      id: `trigger-${i}`,
      kind: 'specy.flows.trigger',
      config: { flowId: target },
    })),
  });

  test('no cycles in acyclic graph', () => {
    const flows = [
      makeFlow('a', ['b']),
      makeFlow('b', ['c']),
      makeFlow('c'),
    ];
    assert.deepEqual(detectTriggerCycles(flows), []);
  });

  test('detects direct 2-cycle', () => {
    const flows = [
      makeFlow('a', ['b']),
      makeFlow('b', ['a']),
    ];
    const cycles = detectTriggerCycles(flows);
    assert.equal(cycles.length, 1);
    assert.ok(cycles[0].includes('a') && cycles[0].includes('b'));
  });

  test('detects 3-cycle', () => {
    const flows = [
      makeFlow('a', ['b']),
      makeFlow('b', ['c']),
      makeFlow('c', ['a']),
    ];
    const cycles = detectTriggerCycles(flows);
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].length, 4); // a → b → c → a
  });

  test('ignores triggers to unknown flows', () => {
    const flows = [
      makeFlow('a', ['nonexistent']),
    ];
    assert.deepEqual(detectTriggerCycles(flows), []);
  });

  test('detects self-loop', () => {
    const flows = [makeFlow('a', ['a'])];
    const cycles = detectTriggerCycles(flows);
    assert.equal(cycles.length, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Authoring primitives
// ─────────────────────────────────────────────────────────────────────────────

describe('defineFlow / step / confirm', () => {
  test('defineFlow validates and returns the definition', () => {
    const flow = defineFlow(validFlow);
    assert.equal(flow.id, 'order-fulfillment');
    assert.equal(flow.steps.length, 2);
  });

  test('defineFlow throws on invalid definition', () => {
    assert.throws(() => defineFlow({ id: 'INVALID', title: 'T', trigger: { kind: 'manual' }, steps: [] }));
  });

  test('step() creates a valid step definition', () => {
    const s = step('load-order', 'specy.objects.read', { objectType: 'order' }, { title: 'Load Order' });
    assert.equal(s.id, 'load-order');
    assert.equal(s.kind, 'specy.objects.read');
    assert.equal(s.title, 'Load Order');
  });

  test('step() rejects invalid IDs', () => {
    assert.throws(() => step('InvalidID', 'custom', {}));
  });

  test('confirm() validates config', () => {
    const c = confirm({ title: 'Freigeben?', roles: ['support'], timeout: '72 hours', onTimeout: 'fail' });
    assert.equal(c.kind, 'specy.confirm');
    assert.equal(c.config.title, 'Freigeben?');
  });

  test('confirm() rejects missing roles', () => {
    assert.throws(() => confirm({ title: 'T', roles: [], timeout: '1 hour', onTimeout: 'fail' }));
  });

  test('confirm() rejects timeout over 7 days', () => {
    assert.throws(() => confirm({ title: 'T', roles: ['support'], timeout: '30 days', onTimeout: 'fail' }));
  });

  test('confirm() accepts onTimeout extend with maxExtensions', () => {
    const c = confirm({ title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions: 52 });
    assert.equal(c.config.onTimeout, 'extend');
    assert.equal(c.config.maxExtensions, 52);
  });

  test('confirm() rejects extend without or with invalid maxExtensions', () => {
    assert.throws(
      () => confirm({ title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend' }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_max_extensions',
    );
    assert.throws(
      () => confirm({ title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions: 0 }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'invalid_max_extensions',
    );
    assert.throws(
      () => confirm({ title: 'T', roles: ['support'], timeout: '7 days', onTimeout: 'extend', maxExtensions: 53 }),
      (err) => err instanceof SpecyFlowValidationError && err.code === 'max_extensions_too_high',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Instance ID helpers (D2, D3)
// ─────────────────────────────────────────────────────────────────────────────

describe('instance ID helpers (D2/D3)', () => {
  test('buildFlowInstanceId embeds definition digest', () => {
    const id = buildFlowInstanceId('order-fulfillment', 'abcdef1234567890', 'run-001');
    assert.equal(id, 'order-fulfillment--abcdef12--run-001');
  });

  test('parseFlowInstanceId round-trips', () => {
    const id = buildFlowInstanceId('my-flow', 'deadbeefcafe', 'uuid-1234');
    const parsed = parseFlowInstanceId(id);
    assert.deepEqual(parsed, { flowId: 'my-flow', digest8: 'deadbeef', runId: 'uuid-1234' });
  });

  test('parseFlowInstanceId returns null for invalid format', () => {
    assert.equal(parseFlowInstanceId('no-dashes-here'), null);
    assert.equal(parseFlowInstanceId('a--b'), null);
    assert.equal(parseFlowInstanceId('a--b--c--d'), null);
  });

  test('buildChildInstanceId is deterministic (D3)', () => {
    const id1 = buildChildInstanceId('parent--abc12345--run1', 'trigger-step', 'child-flow');
    const id2 = buildChildInstanceId('parent--abc12345--run1', 'trigger-step', 'child-flow');
    assert.equal(id1, id2);
    assert.equal(id1, 'parent--abc12345--run1--trigger-step--child-flow');
  });

  test('different digests produce different instance IDs (D2)', () => {
    const id1 = buildFlowInstanceId('flow', 'aaaabbbbcccc', 'run1');
    const id2 = buildFlowInstanceId('flow', 'ddddeeeeffff', 'run1');
    assert.notEqual(id1, id2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Error types
// ─────────────────────────────────────────────────────────────────────────────

describe('error types', () => {
  test('SpecyFlowError has code and status', () => {
    const err = new SpecyFlowError('test', 'test_code', 400);
    assert.equal(err.code, 'test_code');
    assert.equal(err.status, 400);
    assert.equal(err.name, 'SpecyFlowError');
  });

  test('SpecyFlowValidationError defaults to 422', () => {
    const err = new SpecyFlowValidationError('invalid');
    assert.equal(err.status, 422);
    assert.equal(err.code, 'flow_validation');
  });

  test('SpecyFlowTimeoutError has 408', () => {
    const err = new SpecyFlowTimeoutError('timed out');
    assert.equal(err.status, 408);
    assert.equal(err.code, 'flow_timeout');
  });

  test('SpecyFlowDeniedError carries decision payload', () => {
    const payload = { decision: 'deny', userId: 'user-1', decidedAt: '2026-01-01T00:00:00Z', confirmationId: 'c1' };
    const err = new SpecyFlowDeniedError('denied', payload);
    assert.equal(err.status, 403);
    assert.equal(err.code, 'flow_denied');
    assert.deepEqual(err.decision, payload);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Runtime primitives
// ─────────────────────────────────────────────────────────────────────────────

describe('createSpecyPrimitives', () => {
  test('http.request makes fetch calls', async () => {
    const mockFetch = async (url, init) => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: true, url }),
      text: async () => 'ok',
    });
    const primitives = createSpecyPrimitives({
      env: {},
      identity: {},
      params: { flowId: 'test', definitionDigest: 'abc', trigger: { kind: 'manual' } },
      fetchFn: mockFetch,
    });
    const result = await primitives.http.request('https://example.com/api');
    assert.deepEqual(result, { success: true, url: 'https://example.com/api' });
  });

  test('http.request throws on non-ok response', async () => {
    const mockFetch = async () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'text/plain' },
      text: async () => 'error',
    });
    const primitives = createSpecyPrimitives({
      env: {},
      identity: {},
      params: { flowId: 'test', definitionDigest: 'abc', trigger: { kind: 'manual' } },
      fetchFn: mockFetch,
    });
    await assert.rejects(
      () => primitives.http.request('https://example.com/fail'),
      (err) => err instanceof SpecyFlowError && err.code === 'http_error',
    );
  });

  test('objects.read throws when D1 unavailable', async () => {
    const primitives = createSpecyPrimitives({
      env: {},
      identity: {},
      params: { flowId: 'test', definitionDigest: 'abc', trigger: { kind: 'manual' } },
    });
    await assert.rejects(
      () => primitives.objects.read('order', 'order-1'),
      (err) => err instanceof SpecyFlowError && err.code === 'd1_unavailable',
    );
  });

  test('objects.read delegates to D1 binding', async () => {
    const mockD1 = {
      getObject: async (identity, type, id) => ({ id, type, data: { name: 'Test' } }),
      listObjects: async () => [],
      listPages: async () => [],
      getPage: async () => null,
    };
    const primitives = createSpecyPrimitives({
      env: {},
      identity: { userId: 'u1' },
      params: { flowId: 'test', definitionDigest: 'abc', trigger: { kind: 'manual' } },
      d1: mockD1,
    });
    const result = await primitives.objects.read('order', 'order-1');
    assert.equal(result.id, 'order-1');
    assert.equal(result.type, 'order');
  });
});

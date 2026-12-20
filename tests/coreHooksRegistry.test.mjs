import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseCoreHookDefinitions,
  lintCoreHooks,
  diffCoreHooksRegistry,
  detectBreakingContractChanges,
  buildCoreHooksUpsertSql,
  readCoreHookSources,
  readAllHookSources,
} from '../scripts/lib/core-hooks.mjs';

// Behavior contract: every core hook target in the real source tree is
// annotated with the "Core hook target:" protocol, parsed into exactly one
// registry row, and its annotated target matches the constant value.
test('parses the real annotated hook constants into registry rows', () => {
  const sources = readAllHookSources();
  const { definitions, errors } = parseCoreHookDefinitions(sources);

  assert.deepEqual(errors, []);
  assert.ok(definitions.length >= 20, `expected the full target set, got ${definitions.length}`);

  const targets = new Set(definitions.map((d) => d.target));
  for (const expected of [
    'settings.defaultLanding.options',
    'settings.defaultLanding.resolve',
    'settings.defaultLanding.path',
    'media.url.resolve',
    'forms.fileUpload.builder',
    'knowledgeBase.entity.actions',
    'knowledgeBase.entity.afterCreate',
    'isibot.flow.types',
    'workspace.organization',
    'mcp.tools',
    'knowledgeBase.sync.invoke',
    'storage.tenant.policy',
    'storage.tenant.sources',
    'forms.fileUpload.upload',
    'forms.fileUpload.notification',
    'queue.message',
    'authz.session.enrich',
    'authz.access.decide',
    'knowledgeBase.sync.sources',
    'knowledgeBase.prompt.context',
    'knowledgeBase.settings.sections',
    'knowledgeBase.settings.visibility',
    'admin.connections.sections',
    'system.scheduled',
  ]) {
    assert.ok(targets.has(expected), `missing registered target: ${expected}`);
  }

  const statuses = definitions.map((d) => d.status);
  assert.ok(statuses.every((s) => ['wired', 'unwired', 'declared'].includes(s)));
  assert.ok(definitions.every((d) => d.description.length > 0, 'every target carries a description'));
  // Core targets are annotated in src/ + api/; plugin targets in the plugin
  // workspace (provider-resolved from plugins/<slug>/).
  assert.ok(definitions.every((d) =>
    d.source_file.startsWith('src/')
    || d.source_file.startsWith('api/')
    || (d.source_file.startsWith('plugins/') && d.provider !== 'core')));
});

// The real source tree must satisfy all dispatch-lint rules — this is the
// same check predev/prebuild enforces.
test('the real source tree passes the dispatch lint', () => {
  const sources = readCoreHookSources();
  const { definitions, errors } = parseCoreHookDefinitions(sources);
  assert.deepEqual(errors, []);

  const issues = lintCoreHooks(sources, definitions);
  assert.deepEqual(issues, []);
});

test('dispatch lint rejects unregistered literals', () => {
  const sources = [{ file: 'src/x.ts', content: `const hooks = getPluginHooks('not.registered.target', []);\n` }];
  const issues = lintCoreHooks(sources, [{ target: 'known.target', status: 'unwired', constant_name: 'X_HOOK', source_file: 'src/y.ts' }]);
  assert.ok(issues.some((i) => i.rule === 'dispatch-literal-unregistered' && i.message.includes('not.registered.target')));
});

test('dispatch lint rejects wired targets that are never dispatched', () => {
  const sources = [{ file: 'src/hook.ts', content: "/**\n * Core hook target: `dead.target`\n * Scope: api · Kind: transform · Status: wired\n * Dispatch: nowhere\n * Context: Ctx\n *\n * Nothing dispatches this.\n */\nexport const DEAD_TARGET_HOOK = 'dead.target';\n" }];
  const { definitions, errors } = parseCoreHookDefinitions(sources);
  assert.deepEqual(errors, []);

  const issues = lintCoreHooks(sources, definitions);
  assert.ok(issues.some((i) => i.rule === 'wired-target-never-dispatched' && i.message.includes('dead.target')));
});

test('dispatch lint rejects unannotated hook-shaped constants', () => {
  const sources = [{ file: 'src/x.ts', content: "export const MYSTERY_HOOK = 'mystery.dotted.target';\n" }];
  const issues = lintCoreHooks(sources, []);
  assert.ok(issues.some((i) => i.rule === 'hook-constant-unannotated' && i.message.includes('MYSTERY_HOOK')));
});

test('dispatch lint tolerates duplicate unannotated constants of registered targets', () => {
  const sources = [{ file: 'api/x.ts', content: "export const KNOWN_TARGET_HOOK = 'known.target';\n" }];
  const issues = lintCoreHooks(sources, [{ target: 'known.target', status: 'wired', constant_name: 'KNOWN_TARGET_HOOK', source_file: 'api/x.ts' }]);
  assert.ok(!issues.some((i) => i.rule === 'hook-constant-unannotated'));
});

test('duplicate annotations for the same target are a parse error', () => {
  const block = (file) => ({ file, content: "/**\n * Core hook target: `dup.target`\n * Scope: ui · Kind: transform · Status: wired\n * Dispatch: somewhere\n * Context: Ctx\n *\n * First definition.\n */\nexport const DUP_TARGET_HOOK = 'dup.target';\n" });
  const { errors } = parseCoreHookDefinitions([block('src/a.ts'), block('src/b.ts')]);
  assert.ok(errors.some((e) => e.message.includes('Duplicate annotation')));
});

test('annotated target must match the declared constant value', () => {
  const sources = [{ file: 'src/a.ts', content: "/**\n * Core hook target: `one.target`\n * Scope: ui · Kind: transform · Status: wired\n * Dispatch: somewhere\n * Context: Ctx\n *\n * Description.\n */\nexport const ONE_TARGET_HOOK = 'two.target';\n" }];
  const { errors } = parseCoreHookDefinitions(sources);
  assert.ok(errors.some((e) => e.message.includes('does not match the declared constant')));
});

const baseDef = (overrides) => ({
  target: 'a.target', scope: 'ui', kind: 'transform', status: 'wired', description: 'A',
  dispatch_point: 'x.ts', context_type: 'Ctx', source_file: 'src/a.ts',
  provider: 'core', runtime_tiers: ['build_time'], contract_version: '1.0.0',
  contract_schema: null, required_entitlement: null, deprecated_since: null,
  ...overrides,
});
const baseRow = (overrides) => ({
  target: 'a.target', scope: 'ui', kind: 'transform', status: 'wired', description: 'A',
  dispatch_point: 'x.ts', context_type: 'Ctx', source_file: 'src/a.ts',
  provider: 'core', runtime_tiers: ['build_time'], contract_version: '1.0.0',
  contract_schema: null, required_entitlement: null, deprecated_since: null,
  ...overrides,
});

test('diff detects missing, stale and drifted rows', () => {
  const definitions = [
    baseDef({}),
    baseDef({ target: 'b.target', scope: 'api', kind: 'observer', source_file: 'api/b.ts', context_type: null, description: 'B', dispatch_point: 'y.ts' }),
  ];

  const missing = diffCoreHooksRegistry(definitions, []);
  assert.deepEqual(missing, ['missing in database: a.target (src/a.ts)', 'missing in database: b.target (api/b.ts)']);

  const stale = diffCoreHooksRegistry(definitions, [{ target: 'gone.target' }]);
  assert.ok(stale.some((d) => d.includes('stale database row: gone.target')));
  assert.ok(stale.some((d) => d.includes('missing in database: a.target')));

  const drifted = diffCoreHooksRegistry(definitions, [
    baseRow({ status: 'unwired' }),
    baseRow({ target: 'b.target', scope: 'api', kind: 'observer', source_file: 'api/b.ts', context_type: null, description: 'B', dispatch_point: 'y.ts' }),
  ]);
  assert.deepEqual(drifted, ["field drift on a.target.status: database='unwired' code='wired'"]);

  assert.deepEqual(diffCoreHooksRegistry(definitions, [
    baseRow({}),
    baseRow({ target: 'b.target', scope: 'api', kind: 'observer', source_file: 'api/b.ts', context_type: null, description: 'B', dispatch_point: 'y.ts' }),
  ]), []);

  // Tier arrays and contract schemas compare semantically (order-insensitive).
  const tiersDef = baseDef({ target: 't.target', runtime_tiers: ['tier2_bridge', 'tier1_slot'], contract_schema: { type: 'object', properties: { a: { type: 'string' } } }, kind: 'slot', source_file: 'src/t.ts', dispatch_point: 't.tsx' });
  const tiersRow = baseRow({ target: 't.target', runtime_tiers: ['tier1_slot', 'tier2_bridge'], contract_schema: { properties: { a: { type: 'string' } }, type: 'object' }, kind: 'slot', source_file: 'src/t.ts', dispatch_point: 't.tsx' });
  assert.deepEqual(diffCoreHooksRegistry([tiersDef], [tiersRow]), []);
});

test('upsert SQL is idempotent, escapes quotes and prunes stale rows per provider', () => {
  const sql = buildCoreHooksUpsertSql([
    { target: 'quote.target', scope: 'ui', kind: 'transform', status: 'wired', description: "handler's context", dispatch_point: 'x.ts', context_type: null, source_file: 'src/x.ts', provider: 'core', runtime_tiers: ['build_time'], contract_version: '1.0.0', contract_schema: null, required_entitlement: null, deprecated_since: null },
    { target: 'pluradash.slot.example', scope: 'ui', kind: 'slot', status: 'wired', description: 'S', dispatch_point: 'p.tsx', context_type: null, source_file: 'plugins/pluradash/src/x.ts', provider: 'pluradash', runtime_tiers: ['tier1_slot'], contract_version: '1.0.0', contract_schema: { type: 'object' }, required_entitlement: 'paid_seat', deprecated_since: null },
  ], ['core', 'pluradash']);
  assert.ok(sql.startsWith('BEGIN;'));
  assert.ok(sql.trimEnd().endsWith('COMMIT;'));
  assert.ok(sql.includes('ON CONFLICT (target) DO UPDATE'));
  assert.ok(sql.includes("'handler''s context'"));
  assert.ok(sql.includes('updated_at = now()'));
  // Tier + contract columns land in the row.
  assert.match(sql, /ARRAY\['tier1_slot'\]::text\[]/);
  assert.match(sql, /'\{\"type\":\"object\"\}'::jsonb/);
  assert.ok(sql.includes("'paid_seat'"));
  // Pruning is provider-scoped: only providers present in this build are
  // candidates; another provider's rows can never be wiped.
  assert.match(sql, /DELETE FROM public\.core_hooks\nWHERE provider = ANY\(ARRAY\['core', 'pluradash'\]\)\n  AND target <> ALL\(ARRAY\[/);
  assert.ok(sql.includes("'pluradash.slot.example'"));

  // An uninstalled plugin's provider is no longer active — its rows are NOT
  // pruned by core sync (the uninstall flow owns its cleanup).
  const coreOnly = buildCoreHooksUpsertSql(
    [{ target: 'a.target', scope: 'ui', kind: 'transform', status: 'wired', description: 'A', dispatch_point: 'x.ts', context_type: null, source_file: 'src/x.ts', provider: 'core', runtime_tiers: ['build_time'], contract_version: '1.0.0', contract_schema: null, required_entitlement: null, deprecated_since: null }],
    ['core'],
  );
  assert.ok(!coreOnly.includes("'pluradash'"));

  // No providers active at all ⇒ the transaction touches nothing.
  const empty = buildCoreHooksUpsertSql([], []);
  assert.ok(empty.startsWith('BEGIN;'));
  assert.ok(empty.includes('-- no providers active'));
  assert.ok(!empty.includes('DELETE FROM public.core_hooks'));
});


// ─── Phase 1: provider ownership, runtime tiers, contract schemas ──────────

test('namespace lint rejects unprefixed plugin targets and core namespace hijacking', () => {
  const sources = [{ file: 'plugins/pluradash/src/x.ts', content: 'export const X = 1;\n', provider: 'pluradash' }];
  const definitions = [
    { target: 'organization.panel', provider: 'pluradash', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: { type: 'object' }, constant_name: 'X', source_file: 'plugins/pluradash/src/x.ts' },
    { target: 'pluradash.hijacked', provider: 'core', status: 'unwired', kind: 'transform', runtime_tiers: ['build_time'], contract_schema: null, constant_name: 'Y', source_file: 'src/y.ts' },
  ];
  const issues = lintCoreHooks(sources, definitions);
  assert.ok(issues.some((i) => i.rule === 'namespace-prefix-violation' && i.message.includes("'organization.panel'")));
  assert.ok(issues.some((i) => i.rule === 'namespace-prefix-violation' && i.message.includes('pluradash.hijacked')));
});

test('wired plugin targets must be dispatched inside their own provider tree', () => {
  const pluginSource = { file: 'plugins/pluradash/src/slot.ts', content: "/**\n * Hook target: `pluradash.ghost.slot`\n * Provider: pluradash \u00b7 Scope: ui \u00b7 Kind: slot \u00b7 Status: wired\n * Dispatch: nowhere\n * Tiers: tier1_slot\n * Version: 1.0.0\n *\n * Ghost hook.\n */\nexport const PLURADASH_GHOST_SLOT = 'pluradash.ghost.slot';\n", provider: 'pluradash' };
  const { definitions, errors } = parseCoreHookDefinitions([pluginSource]);
  assert.deepEqual(errors, []);

  // Not referenced anywhere in the pluradash tree ⇒ wired claim is false.
  const issues = lintCoreHooks([pluginSource], definitions);
  assert.ok(issues.some((i) => i.rule === 'wired-target-never-dispatched' && i.message.includes('pluradash.ghost.slot')));

  // Referenced in its own provider directory ⇒ satisfied.
  const consumer = { file: 'plugins/pluradash/src/page.tsx', content: '<RuntimeSlot target={PLURADASH_GHOST_SLOT} />;\n', provider: 'pluradash' };
  const rest = lintCoreHooks([pluginSource, consumer], definitions).filter((i) => i.rule === 'wired-target-never-dispatched');
  assert.deepEqual(rest, []);

  // Dispatching it from CORE does not satisfy the plugin's obligation.
  const coreConsumer = { file: 'src/elsewhere.tsx', content: '<RuntimeSlot target={PLURADASH_GHOST_SLOT} />;\n' };
  assert.ok(lintCoreHooks([pluginSource, coreConsumer], definitions).some((i) => i.rule === 'wired-target-never-dispatched'));
});

test('runtime tiers require declarative kinds and a contract schema', () => {
  const sources = [{ file: 'src/x.ts', content: 'export const X = 1;\n' }];
  const definitions = [
    { target: 'a.transform', provider: 'core', status: 'wired', kind: 'transform', runtime_tiers: ['tier1_action'], contract_schema: { type: 'object' }, constant_name: 'A', source_file: 'src/x.ts' },
    { target: 'b.slot', provider: 'core', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: null, constant_name: 'B', source_file: 'src/x.ts' },
    { target: 'c.slot', provider: 'core', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: { type: 'object' }, constant_name: 'C', source_file: 'src/x.ts' },
  ];
  const issues = lintCoreHooks(sources, definitions);
  assert.ok(issues.some((i) => i.rule === 'runtime-contract-violation' && i.message.includes('a.transform') && i.message.includes('imperative')));
  assert.ok(issues.some((i) => i.rule === 'runtime-contract-violation' && i.message.includes('b.slot') && i.message.includes('no contract schema')));
  assert.ok(!issues.some((i) => i.rule === 'runtime-contract-violation' && i.message.includes('c.slot')));
});

test('safe-schema lint rejects forbidden keys and unbounded nesting', () => {
  const sources = [{ file: 'src/x.ts', content: 'export const X = 1;\n' }];
  const definitions = [
    { target: 'evil.slot', provider: 'core', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: { type: 'object', properties: { rawHtml: { type: 'string' } } }, constant_name: 'E', source_file: 'src/x.ts' },
    { target: 'deep.slot', provider: 'core', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: makeNested(20), constant_name: 'D', source_file: 'src/x.ts' },
    { target: 'clean.slot', provider: 'core', status: 'wired', kind: 'slot', runtime_tiers: ['tier1_slot'], contract_schema: makeNested(5), constant_name: 'C', source_file: 'src/x.ts' },
  ];
  const issues = lintCoreHooks(sources, definitions);
  assert.ok(issues.some((i) => i.rule === 'unsafe-schema' && i.message.includes('evil.slot') && i.message.includes('rawHtml')));
  assert.ok(issues.some((i) => i.rule === 'unsafe-schema' && i.message.includes('deep.slot') && i.message.includes('nesting limit')));
  assert.ok(!issues.some((i) => i.rule === 'unsafe-schema' && i.message.includes('clean.slot')));
});

function makeNested(depth) {
  let node = { type: 'string' };
  for (let i = 0; i < depth; i++) node = { type: 'object', properties: { nested: node } };
  return node;
}

test('breaking-change guard flags schema changes without a version bump', () => {
  const definitions = [
    baseDef({ target: 'c.target', contract_schema: { type: 'object', properties: { b: { type: 'string' } } }, contract_version: '1.0.0', kind: 'slot', runtime_tiers: ['tier1_slot'], required_entitlement: null, deprecated_since: null, dispatch_point: 'x.ts', context_type: null }),
    baseDef({ target: 'd.target', contract_schema: { type: 'object', properties: { b: { type: 'string' } } }, contract_version: '1.1.0', kind: 'slot', runtime_tiers: ['tier1_slot'], required_entitlement: null, deprecated_since: null, dispatch_point: 'x.ts', context_type: null }),
    baseDef({ target: 'e.target', contract_version: '1.1.0', kind: 'slot', runtime_tiers: ['tier1_slot'], required_entitlement: null, deprecated_since: null, dispatch_point: 'x.ts', context_type: null }),
  ];
  const rows = [
    baseRow({ target: 'c.target', contract_schema: { type: 'object', properties: { a: { type: 'string' } } }, contract_version: '1.0.0' }),
    baseRow({ target: 'd.target', contract_schema: { type: 'object', properties: { a: { type: 'string' } } }, contract_version: '1.0.0' }),
    baseRow({ target: 'e.target', contract_schema: null, contract_version: '1.0.0' }),
  ];
  const violations = detectBreakingContractChanges(definitions, rows);
  // c.target: schema changed, version unchanged → violation.
  assert.equal(violations.length, 1);
  assert.match(violations[0], /breaking change on c\.target/);
});

test('plugin annotation protocol parses Provider, Tiers, Version and Schema', () => {
  const sources = [{
    file: 'plugins/pluradash/src/hooks/organizationSlots.ts',
    content: [
      '/**',
      ' * Hook target: `pluradash.organization.overview.slot`',
      ' * Provider: pluradash · Scope: ui · Kind: slot · Status: wired',
      ' * Tiers: tier1_slot, tier2_bridge · Version: 1.2.0',
      ' * Dispatch: plugins/pluradash/src/pages/OrganizationPage.tsx → <RuntimeSlot />',
      ' * Schema: ./schemas/organizationOverviewSlot.schema.json',
      ' * Entitlement: paid_seat',
      ' *',
      ' * Renders tenant-configured dashboard blocks.',
      ' */',
      "export const PLURADASH_ORG_OVERVIEW_SLOT = 'pluradash.organization.overview.slot';",
    ].join('\n'),
    baseDir: 'C:/fake/plugin/src/hooks',
    provider: 'pluradash',
  }];
  // Schema file cannot exist at the fake path → parse error names it.
  const { definitions, errors } = parseCoreHookDefinitions(sources);
  assert.equal(definitions.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Contract schema/);
  assert.equal(errors[0].target, 'pluradash.organization.overview.slot');
});

/**
 * frontendBundleBudget.test.mjs — static bundle budgets + code-splitting
 * contract (specs/plans/frontend-performance-testing.md §5).
 *
 * Phase 1 of the frontend performance plan: catches bundle regressions that
 * previously shipped unnoticed (the dashboard once built a single ~3.6 MB JS
 * chunk because every page was statically imported in src/App.tsx).
 *
 * Budget policy — RATCHET, don't fork: these are ceilings, not targets.
 * When a change reduces a real number below the budget, lower the budget to
 * the new measured value + ~3% headroom in the same commit. A budget that
 * fails without a real regression must be fixed in the build, never raised.
 *
 * Skips (with a hint) when dist/ has not been built, so `npm test` stays
 * green in a fresh clone.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = path.join(repoRoot, 'dist', 'assets');
const hasBuild = existsSync(assetsDir);

// --- Budgets (bytes, raw). Measured 2026-12-19 after route-level splitting. ---
const BUDGETS = {
  /** Total JS across all chunks. Measured: 3,584 KB. Ratchet target: ≤ 1.5 MB.
   *  2026-12-22: raised 3,700,000 → 3,710,000 — measured growth (+~4 KB) is
   *  the onboarding/organization UX fixes: WorkspaceOnboardingCard on the
   *  plugin organization page, the shared roleHierarchy module, and the
   *  scope-verified onboarding handlers. No lost code-split boundary (the
   *  per-chunk budgets below still hold).
   *  2026-12-22 (2): raised 3,710,000 → 3,730,000 — measured growth (+~9 KB)
   *  is the managed Edge-DBs feature (Phase 2/4): EdgeDbPage (gated plugin
   *  page with create/migrate/sync/delete UI) and the edge-db admin card.
   *  No lost code-split boundary (per-chunk budgets still hold).
   *  2026-12-26: raised 3,730,000 → 3,770,000 — measured growth (+15,904 bytes)
   *  is Project Resource Bindings: 14,578 bytes for the new lazy
   *  VerwaltungBindings overview chunk and ~1.3 KB for Edge-DB linking/main
   *  changes. No lost code-split boundary (main and largest-lazy budgets hold).
   *  2026-12-27: raised 3,770,000 → 4,000,000 — measured total 3,945,185 bytes.
   *  The PluraDash flowchart adds 198,202 bytes in two lazy chunks (180,061
   *  canvas + 18,141 page/list); the eager chunk is 1,118,234 bytes and remains
   *  below its existing ceiling. No layout engine was added. A dedicated lazy
   *  flowchart ceiling below prevents unreviewed growth in this feature.
   *  2026-12-29: raised 4,000,000 → 4,100,000 with owner approval — measured
   *  total 4,001,052 bytes after project Apps isolate/container topology and
   *  lightweight deploy-target management. The eager chunk remains 1,125,498
   *  bytes and the largest lazy chunk 558,175 bytes; no split boundary was lost.
   *  2026-12-30: development-only Terser pass measured 3,976,478 bytes with the
   *  lazy Control Center panel included. Owner ceiling remains 4,100,000; the
   *  operational budget is ratcheted to 4,096,000 (measured + ~3%). */
  totalJs: 4_096_000,
  /** Largest single eager chunk. Terser measured 1,119,082 bytes; the budget is
   *  retained because measured + ~3% would exceed it and increases are forbidden. */
  mainChunk: 1_150_000,
  /** Largest lazy chunk. Terser measured 550,416 bytes; ratcheted to measured + ~3%. */
  largestLazyChunk: 567_000,
  /** PluraDash React Flow canvas only. Terser measured 179,098 bytes; ratcheted to measured + ~3%. */
  bindingsFlowchartChunk: 184_500,
  /** Minimum number of JS chunks — proves route-level splitting is active. */
  minChunks: 20,
};

const appTsx = hasBuild
  ? readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8')
  : '';

// node:test skip options accept a boolean condition or a string reason.
const skipWithoutBuild = !hasBuild && 'dist/assets missing — run `npm run build` first';

describe('frontend bundle budget (Phase 1, needs `npm run build` first)', () => {
  const jsChunks = hasBuild
    ? readdirSync(assetsDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => ({ name: f, size: statSync(path.join(assetsDir, f)).size }))
    : [];

  it('produces route-level code splitting (many chunks, not one monolith)', { skip: skipWithoutBuild }, () => {
    assert.ok(
      jsChunks.length >= BUDGETS.minChunks,
      `expected ≥ ${BUDGETS.minChunks} JS chunks, got ${jsChunks.length} — ` +
      'App.tsx route imports must stay lazy()',
    );
  });

  it(`total JS stays within budget (${(BUDGETS.totalJs / 1024).toFixed(0)} KB)`, { skip: skipWithoutBuild }, () => {
    const total = jsChunks.reduce((sum, c) => sum + c.size, 0);
    assert.ok(
      total <= BUDGETS.totalJs,
      `total JS ${total} bytes exceeds budget ${BUDGETS.totalJs} — ` +
      'check for a new heavy dependency or a lost code-split boundary',
    );
  });

  it('main (eager) chunk stays within budget — it blocks first paint', { skip: skipWithoutBuild }, () => {
    const main = jsChunks
      .filter((c) => c.name.startsWith('index-'))
      .sort((a, b) => b.size - a.size)[0];
    assert.ok(main, 'no index-*.js main chunk found');
    assert.ok(
      main.size <= BUDGETS.mainChunk,
      `main chunk ${main.name} is ${(main.size / 1024).toFixed(0)} KB, ` +
      `budget ${(BUDGETS.mainChunk / 1024).toFixed(0)} KB — ` +
      'something new was pulled into the eager chunk',
    );
  });

  it('largest lazy chunk stays within budget', { skip: skipWithoutBuild }, () => {
    const lazyChunks = jsChunks.filter((c) => !c.name.startsWith('index-'));
    const largest = lazyChunks.sort((a, b) => b.size - a.size)[0];
    assert.ok(largest, 'no lazy chunks found — splitting vanished');
    assert.ok(
      largest.size <= BUDGETS.largestLazyChunk,
      `lazy chunk ${largest.name} is ${(largest.size / 1024).toFixed(0)} KB, ` +
      `budget ${(BUDGETS.largestLazyChunk / 1024).toFixed(0)} KB — ` +
      'split the page or move heavy deps into manualChunks',
    );
  });

  it('keeps React Flow out of the eager chunk and within its dedicated lazy ceiling', { skip: skipWithoutBuild }, () => {
    const main = jsChunks
      .filter((c) => c.name.startsWith('index-'))
      .sort((a, b) => b.size - a.size)[0];
    const flowchart = jsChunks.find((c) => /^BindingsFlowchart-(?!Page)/.test(c.name));
    assert.ok(main, 'no index-*.js main chunk found');
    assert.ok(flowchart, 'no lazy BindingsFlowchart chunk found');
    assert.ok(
      flowchart.size <= BUDGETS.bindingsFlowchartChunk,
      `flowchart chunk ${flowchart.name} is ${flowchart.size} bytes, budget ${BUDGETS.bindingsFlowchartChunk}`,
    );
    const mainSource = readFileSync(path.join(assetsDir, main.name), 'utf8');
    assert.doesNotMatch(mainSource, /react-flow__|@xyflow|ReactFlowProvider/);
  });

  it('App.tsx routes stay lazy: no static page imports besides NotFound', { skip: skipWithoutBuild }, () => {
    // Wiring contract: static imports from ./pages/ or the heavy feature
    // clusters would silently rebuild the monolith chunk.
    const staticPageImports = [...appTsx.matchAll(/import\s+\w+\s+from\s+['"](\.\/pages\/[^'"]+)['"]/g)]
      .map((m) => m[1]);
    assert.deepEqual(
      staticPageImports,
      ['./pages/NotFound'],
      `App.tsx must not statically import pages (found: ${staticPageImports.join(', ')}) — ` +
      'use lazy(() => import(...)); NotFound stays eager by design (tiny, catch-all route)',
    );
    assert.doesNotMatch(
      appTsx,
      /import\s+\w+\s+from\s+['"]\.\/features\/page-builder\//,
      'page-builder must be lazy-loaded — it is the heaviest cluster',
    );
    assert.doesNotMatch(
      appTsx,
      /import\s+\w+\s+from\s+['"]\.\/features\/schema-editor\//,
      'schema-editor must be lazy-loaded',
    );
  });

  it('test/dev-only pages are not shipped (TestLoader was removed 2026-12-19)', { skip: skipWithoutBuild }, () => {
    assert.equal(
      existsSync(path.join(repoRoot, 'src', 'pages', 'TestLoader.tsx')),
      false,
      'TestLoader.tsx must not return to src/pages/',
    );
    assert.doesNotMatch(appTsx, /test-loader|TestLoader/);
  });
});

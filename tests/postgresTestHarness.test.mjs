/**
 * tests/postgresTestHarness.test.mjs — unit tests for the Postgres test
 * suite infrastructure (scripts/lib/postgres-test-harness.mjs).
 *
 * The harness itself is pure logic (discovery + selection resolution) and is
 * tested against a temporary directory — no PAT, no live database needed.
 * The runner/PAT flow is exercised manually (see specs/platform/postgres-tests.md).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  listPostgresTests,
  resolvePostgresTestSelection,
} from '../scripts/lib/postgres-test-harness.mjs';

function makeSuiteDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'specy-pgtest-'));
  for (const f of files) {
    writeFileSync(join(dir, f), '// test stub\n');
  }
  return dir;
}

test('listPostgresTests returns only *.test.mjs files, sorted, underscore-prefixed helpers excluded', () => {
  const dir = makeSuiteDir([
    'b-second.test.mjs',
    'a-first.test.mjs',
    '_helpers.mjs',
    'notes.md',
  ]);
  // Subdirectories are not part of the flat discovery contract.
  mkdirSync(join(dir, 'nested'));
  try {
    assert.deepEqual(listPostgresTests(dir), ['a-first.test.mjs', 'b-second.test.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listPostgresTests returns [] when the suite directory does not exist', () => {
  assert.deepEqual(listPostgresTests(join(tmpdir(), 'specy-does-not-exist-xyz')), []);
});

test('resolvePostgresTestSelection: null selects all (locked runner contract)', () => {
  const dir = makeSuiteDir(['a.test.mjs', 'b.test.mjs']);
  try {
    assert.deepEqual(resolvePostgresTestSelection(null, dir), { tests: ['a.test.mjs', 'b.test.mjs'], all: true });
    assert.deepEqual(resolvePostgresTestSelection('all', dir), { tests: ['a.test.mjs', 'b.test.mjs'], all: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolvePostgresTestSelection: exact name, suffix-less name and unique substring pick one test', () => {
  const dir = makeSuiteDir(['connectivity.test.mjs', 'rbac.checks.test.mjs']);
  try {
    assert.deepEqual(resolvePostgresTestSelection('connectivity.test.mjs', dir), { tests: ['connectivity.test.mjs'], all: false });
    assert.deepEqual(resolvePostgresTestSelection('connectivity', dir), { tests: ['connectivity.test.mjs'], all: false });
    assert.deepEqual(resolvePostgresTestSelection('rbac', dir), { tests: ['rbac.checks.test.mjs'], all: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolvePostgresTestSelection: ambiguous and unknown selections throw with actionable messages', () => {
  const dir = makeSuiteDir(['rbac.checks.test.mjs', 'rbac.grants.test.mjs']);
  try {
    assert.throws(
      () => resolvePostgresTestSelection('rbac', dir),
      /Ambiguous Postgres test selection "rbac" — matches: rbac\.checks\.test\.mjs, rbac\.grants\.test\.mjs/,
    );
    assert.throws(
      () => resolvePostgresTestSelection('nope', dir),
      /No Postgres test matching "nope" — available: rbac\.checks\.test\.mjs, rbac\.grants\.test\.mjs/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolvePostgresTestSelection: single-test selection on an empty suite throws', () => {
  const dir = makeSuiteDir([]);
  try {
    assert.throws(
      () => resolvePostgresTestSelection('connectivity', dir),
      /No Postgres test matching "connectivity" — available: /,
    );
    // 'all' on an empty suite is also an error — the runner must not spawn
    // `node --test` with zero files (it would report "no tests" as success).
    assert.throws(
      () => resolvePostgresTestSelection(null, dir),
      /No Postgres tests found in /,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDotEnv } from '../scripts/lib/env.mjs';
import { resolvePat } from '../scripts/lib/remote-sql.mjs';

test('loadDotEnv reads PAT settings and prefers .env.local over .env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'specy-env-loader-'));
  try {
    writeFileSync(join(dir, '.env'), [
      'SUPABASE_ACCESS_TOKEN=sbp_env_123456',
      'VITE_SUPABASE_URL="https://example.supabase.co"',
      'EMPTY_VALUE=',
      '',
    ].join('\n'));
    writeFileSync(join(dir, '.env.local'), "SUPABASE_ACCESS_TOKEN='sbp_local_123456'\n");

    const vars = loadDotEnv(dir);
    assert.equal(vars.SUPABASE_ACCESS_TOKEN, 'sbp_local_123456');
    assert.equal(vars.VITE_SUPABASE_URL, 'https://example.supabase.co');
    assert.equal(vars.EMPTY_VALUE, '');

    rmSync(join(dir, '.env.local'));
    assert.equal(loadDotEnv(dir).SUPABASE_ACCESS_TOKEN, 'sbp_env_123456');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolvePat uses a process-environment PAT before any prompt', async () => {
  const previous = process.env.SUPABASE_ACCESS_TOKEN;
  process.env.SUPABASE_ACCESS_TOKEN = '  sbp_process_123456  ';
  try {
    assert.equal(await resolvePat(), 'sbp_process_123456');
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_ACCESS_TOKEN;
    else process.env.SUPABASE_ACCESS_TOKEN = previous;
  }
});

#!/usr/bin/env node
/**
 * ensure-registry.mjs
 *
 * Rebuilds generated plugin registry artifacts from workspace plugins in /plugins,
 * then reinstalls any plugin npm packages listed in plugin-deps.json.
 *
 * Run automatically as predev and prebuild so a fresh clone is immediately
 * buildable without having to run install-plugins.mjs first.
 */

import { existsSync, readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { rebuildWorkspacePluginArtifacts } from './lib/plugin-workspace.mjs';

const __dirname          = dirname(fileURLToPath(import.meta.url));
const ROOT               = resolve(__dirname, '..');
const PLUGIN_DEPS_FILE   = join(ROOT, 'plugin-deps.json');

rebuildWorkspacePluginArtifacts();
console.log('i  Rebuilt plugin registry artifacts from /plugins');

// ─── Core hook dispatch lint (Core Hooks Registry) ────────────────────────
// No database dependency: verifies namespace ownership (plugin targets MUST
// be '<plugin>.*'-prefixed; core never hijacks a plugin namespace), that every
// dispatched hook target is annotated/registered, every wired target is
// dispatched within its provider's own tree, runtime-exposed targets are
// declarative slot/action kinds with a JSON Schema contract, and contract
// schemas are safe (no forbidden keys, bounded nesting). Violations abort the
// build, mirroring the binding-intent validation policy.
try {
  const { parseCoreHookDefinitions, lintCoreHooks, readAllHookSources } = await import('./lib/core-hooks.mjs');
  const sources = readAllHookSources();
  const { definitions, errors } = parseCoreHookDefinitions(sources);
  const issues = lintCoreHooks(sources, definitions);
  if (errors.length > 0 || issues.length > 0) {
    for (const error of errors) console.error(`✗ ${error.file}: ${error.target} — ${error.message}`);
    for (const issue of issues) console.error(`✗ ${issue.file} [${issue.rule}] ${issue.message}`);
    console.error('✗ Core hook registry inconsistent — run: npm run hooks:sync -- --lint');
    process.exit(1);
  }
  console.log(`i  Core hook registry lint passed (${definitions.length} target(s) registered in code).`);
} catch (error) {
  console.error('✗ Core hook registry lint crashed:', error?.message ?? error);
  process.exit(1);
}

// ─── Reinstall plugin npm packages (from gitignored plugin-deps.json) ─────────
if (existsSync(PLUGIN_DEPS_FILE)) {
  let deps;
  try { deps = JSON.parse(readFileSync(PLUGIN_DEPS_FILE, 'utf8')); } catch { deps = {}; }

  // Merge all per-plugin deps; last version for a given package wins
  const merged = {};
  for (const pkgMap of Object.values(deps)) {
    for (const [name, version] of Object.entries(pkgMap)) merged[name] = version;
  }
  const pkgs = Object.entries(merged).map(([n, v]) => `${n}@${v}`);

  if (pkgs.length > 0) {
    console.log(`i  Reinstalling ${pkgs.length} plugin package(s) from plugin-deps.json…`);
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    // --no-package-lock: resolve fresh from registry so the CMS lockfile doesn't
    // force conservative (minimum-version) resolution for plugin-managed packages.
    // shell:true — spawning .cmd files (npm.cmd on Windows) without a shell
    // fails with EINVAL on current Node versions.
    const result = spawnSync(npmCmd, ['install', '--no-save', '--legacy-peer-deps', ...pkgs], { cwd: ROOT, stdio: 'pipe', shell: true });
    if (result.status !== 0) {
      console.warn('!  Plugin package install failed. Run manually:');
      console.warn(`   npm install --no-save --legacy-peer-deps ${pkgs.join(' ')}`);
      console.warn(`   (stderr: ${result.stderr?.toString().trim() || '(none)'})`);
    } else {
      console.log('i  Plugin packages ready.');
    }
  }
}

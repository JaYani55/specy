/**
 * core-hooks.mjs — parser + consistency rules for the Core Hooks Registry.
 *
 * Source of truth are the annotated constants in src/ and api/: every core
 * hook target is declared as `export const …_HOOK = '<target>'` preceded by a
 * structured JSDoc comment block ("Core hook target:" protocol, see
 * specs/platform/core-hooks-registry.md). This module
 *
 *   - parses those annotation blocks into registry rows,
 *   - lints dispatch call sites (no raw literals, wired ⇒ dispatched),
 *   - builds the idempotent upsert SQL for `public.core_hooks`.
 *
 * Consumed by scripts/sync-core-hooks.mjs (backfill / --check / --lint) and
 * the predev/prebuild lint step in scripts/ensure-registry.mjs.
 */

import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { join, relative, resolve, dirname } from 'path';

export const ROOT = resolve(import.meta.dirname, '..', '..');
export const HOOK_SOURCE_DIRS = ['src', 'api'];
export const PLUGIN_WORKSPACE_DIR = 'plugins';

const VALID_SCOPES = new Set(['ui', 'api']);
const VALID_KINDS = new Set(['transform', 'observer', 'slot', 'action']);
const VALID_STATUSES = new Set(['wired', 'unwired', 'declared']);
const VALID_TIERS = new Set(['build_time', 'tier1_slot', 'tier1_action', 'tier2_bridge']);
const RUNTIME_TIERS = new Set(['tier1_slot', 'tier1_action', 'tier2_bridge']);
const DEFAULT_CONTRACT_VERSION = '1.0.0';

/**
 * Safe-schema policy (plan §3 rule 4): property names that may never appear
 * anywhere inside a runtime contract schema — they would smuggle executable
 * content or credentials through a declarative surface.
 */
export const FORBIDDEN_SCHEMA_KEYS = new Set(['rawhtml', 'script', 'jwt', 'authorization', 'innerhtml', 'eval']);
export const MAX_SCHEMA_DEPTH = 12;

// Both spellings are valid: 'Core hook target:' (core annotations in src/ +
// api/) and 'Hook target:' (plugin annotations in plugins/<slug>/).
const TARGET_HEADER_RE = /^\s*\*?\s*(?:Core hook target|Hook target):\s*`([^`]+)`\s*$/;
const CLASSIFICATION_RE = /Scope:\s*(ui|api)\s*[·|]\s*Kind:\s*(transform|observer|slot|action)(?:\s*[·|]\s*Status:\s*(wired|unwired|declared))?/;
const DISPATCH_RE = /^\s*\*?\s*Dispatch:\s*(.+)$/;
const CONTEXT_RE = /^\s*\*?\s*Context:\s*(.+)$/;
const PROVIDER_RE = /^\s*\*?\s*Provider:\s*(\S+)\s*$/;
const TIERS_RE = /^\s*\*?\s*Tiers:\s*(.+)$/;
const VERSION_RE = /^\s*\*?\s*Version:\s*(\S+)\s*$/;
const SCHEMA_PATH_RE = /^\s*\*?\s*Schema:\s*(\S+)\s*$/;
const SCOPE_RE = /^\*?\s*Scope:\s*(ui|api)\s*$/;
const KIND_RE = /^\*?\s*Kind:\s*(transform|observer|slot|action)\s*$/;
const STATUS_RE = /^\*?\s*Status:\s*(wired|unwired|declared)\s*$/;
const ENTITLEMENT_RE = /^\s*\*?\s*Entitlement:\s*(\S+)\s*$/;
const DEPRECATED_RE = /^\s*\*?\s*Deprecated:\s*(\S+)\s*$/;
const CONST_DECL_RE = /^(?:export\s+)?const\s+(\w+)\s*=\s*'([^']+)'\s*;/;
const HOOK_CONST_RE = /(?:export\s+)?const\s+(\w*HOOK\w*)\s*=\s*'([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)'/g;
// `typeof x.target === 'string'` is a type check, not a hook dispatch —
// literals equal to JS primitive type names are never hook targets and are
// ignored.
const JS_TYPE_NAME_LITERALS = new Set(['string', 'number', 'boolean', 'undefined', 'object', 'function', 'symbol', 'bigint']);
const DISPATCH_LITERAL_RES = [
  /getPluginHooks\(\s*'([^']+)'/g,
  /\.target\s*===\s*'([^']+)'/g,
];

/**
 * Recursively collect TypeScript source files below the repo root's src/ and
 * api/ directories (the core hook surface; the plugin workspace lives in
 * /plugins and is never scanned).
 */
export function collectCoreHookSourceFiles(root = ROOT) {
  const files = [];
  for (const dir of HOOK_SOURCE_DIRS) {
    const walk = (current) => {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'dist') continue;
          walk(full);
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(join(root, dir));
  }
  return files;
}

export function readCoreHookSources(root = ROOT) {
  return collectCoreHookSourceFiles(root).map((file) => ({
    file: relative(root, file).split('\\').join('/'),
    content: readFileSync(file, 'utf8'),
    baseDir: root,
    provider: null, // resolved to 'core' by the parser
  }));
}

/**
 * Discover build-time plugin hook sources from the workspace: every
 * plugins/<dir>/ with a plugin.json contributes its src/ + api/ trees WITHOUT
 * importing anything into core — files are only read for annotation parsing.
 * The provider slug comes from plugin.json `id` (fallback: directory name).
 */
export function collectPluginHookSources(root = ROOT) {
  const sources = [];
  const pluginsDir = join(root, PLUGIN_WORKSPACE_DIR);
  if (!existsSync(pluginsDir)) return sources;

  let pluginDirs;
  try {
    pluginDirs = readdirSync(pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return sources;
  }

  for (const entry of pluginDirs) {
    const pluginDir = join(pluginsDir, entry.name);
    let slug = entry.name;
    try {
      const manifestPath = join(pluginDir, 'plugin.json');
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (typeof manifest.id === 'string' && manifest.id.trim()) slug = manifest.id.trim();
      }
    } catch {
      // unreadable manifest — fall back to the directory name
    }

    for (const sub of HOOK_SOURCE_DIRS) {
      const base = join(pluginDir, sub);
      if (!existsSync(base)) continue;
      const walk = (current) => {
        let entries;
        try {
          entries = readdirSync(current, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const full = join(current, e.name);
          if (e.isDirectory()) {
            if (e.name === 'node_modules' || e.name === 'dist') continue;
            walk(full);
          } else if (e.isFile() && /\.(ts|tsx)$/.test(e.name)) {
            sources.push({
              file: relative(root, full).split('\\').join('/'),
              content: readFileSync(full, 'utf8'),
              baseDir: dirname(full),
              provider: slug,
            });
          }
        }
      };
      walk(base);
    }
  }
  return sources;
}

/** Core (src/ + api/) plus plugin workspace sources — the full registry scan surface. */
export function readAllHookSources(root = ROOT) {
  return [...readCoreHookSources(root), ...collectPluginHookSources(root)];
}

export function discoverPluginSlugs(root = ROOT) {
  return [...new Set(collectPluginHookSources(root).map((s) => s.provider))];
}

function stripCommentNoise(line) {
  return line.replace(/^\s*\/\*\*?\s*/, '').replace(/\*\/\s*$/, '').trimEnd();
}

/**
 * Parse all annotated hook definitions from the given sources.
 * Returns { definitions, errors } — definitions carry exactly the fields of
 * the `public.core_hooks` registry table.
 */
export function parseCoreHookDefinitions(sources) {
  const definitions = [];
  const errors = [];

  for (const source of sources) {
    const { file, content } = source;
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const header = lines[i].match(TARGET_HEADER_RE);
      if (!header) continue;

      const target = header[1];
      let scope = null;
      let kind = null;
      let status = 'wired';
      let dispatch = null;
      let contextType = null;
      let provider = null;
      let tiers = null;
      let contractVersion = null;
      let schemaPath = null;
      let requiredEntitlement = null;
      let deprecatedSince = null;
      const descriptionLines = [];

      // Walk the comment block until it closes.
      let j = i + 1;
      let closed = false;
      for (; j < lines.length && j - i < 60; j++) {
        const raw = lines[j];
        if (raw.includes('*/')) { closed = true; break; }
        const line = stripCommentNoise(raw);
        if (!line.trim() || line.trim() === '*') continue;

        // Try the combined `Scope · Kind · Status` classification on the full
        // line first (the historical core format), then parse remaining fields
        // segment-wise: annotation fields may share a line separated by '·'
        // (e.g. `Tiers: tier1_slot, tier2_bridge · Version: 1.2.0`).
        const classification = line.match(CLASSIFICATION_RE);
        if (classification) {
          scope = classification[1];
          kind = classification[2];
          if (classification[3]) status = classification[3];
          continue;
        }

        const segments = line.split('\u00b7').map((s) => s.trim()).filter(Boolean);
        let consumedAny = false;
        for (const segment of segments) {
          let match;
          if ((match = segment.match(DISPATCH_RE))) { dispatch = match[1].trim(); consumedAny = true; continue; }
          if ((match = segment.match(CONTEXT_RE))) { contextType = match[1].trim(); consumedAny = true; continue; }
          if ((match = segment.match(PROVIDER_RE))) { provider = match[1]; consumedAny = true; continue; }
          if (!scope && (match = segment.match(SCOPE_RE))) { scope = match[1]; consumedAny = true; continue; }
          if (!kind && (match = segment.match(KIND_RE))) { kind = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(STATUS_RE))) { status = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(TIERS_RE))) { tiers = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(VERSION_RE))) { contractVersion = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(SCHEMA_PATH_RE))) { schemaPath = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(ENTITLEMENT_RE))) { requiredEntitlement = match[1]; consumedAny = true; continue; }
          if ((match = segment.match(DEPRECATED_RE))) { deprecatedSince = match[1]; consumedAny = true; continue; }
        }
        if (!consumedAny) {
          descriptionLines.push(line.replace(/^\s*\*\s?/, '').trim());
        }
      }

      if (!closed) {
        errors.push({ file, target, message: 'Annotation block is never closed.' });
        continue;
      }

      // The annotated constant must follow the block.
      let constantName = null;
      let constTarget = null;
      for (let k = j + 1; k < Math.min(j + 6, lines.length); k++) {
        const decl = lines[k].match(CONST_DECL_RE);
        if (decl) { constantName = decl[1]; constTarget = decl[2]; break; }
        if (lines[k].trim()) break; // non-empty, non-declaration line ends the window
      }

      if (!scope || !kind || !dispatch) {
        errors.push({ file, target, message: 'Annotation is missing Scope/Kind/Status or Dispatch line.' });
        continue;
      }
      if (!VALID_SCOPES.has(scope) || !VALID_KINDS.has(kind) || !VALID_STATUSES.has(status)) {
        errors.push({ file, target, message: `Invalid classification: scope=${scope} kind=${kind} status=${status}.` });
        continue;
      }
      if (!constantName) {
        errors.push({ file, target, message: 'No `export const … = \'<target>\'` declaration follows the annotation block.' });
        continue;
      }
      if (constTarget !== target) {
        errors.push({ file, target, message: `Annotated target does not match the declared constant value ('${constTarget}').` });
        continue;
      }

      // Provider resolution: explicit `Provider:` line wins; plugin workspace
      // files fall back to their plugin slug; everything else is core.
      const resolvedProvider = provider ?? source.provider ?? 'core';

      // Runtime tiers: default build_time; explicit `Tiers:` line is split and
      // validated. build_time may be combined with runtime tiers.
      let runtimeTiers = ['build_time'];
      if (tiers !== null) {
        runtimeTiers = tiers.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
        const invalid = runtimeTiers.filter((t) => !VALID_TIERS.has(t));
        if (invalid.length > 0 || runtimeTiers.length === 0) {
          errors.push({ file, target, message: `Invalid runtime tier(s): ${tiers}. Valid: ${[...VALID_TIERS].join(', ')}.` });
          continue;
        }
      }

      // Contract schema: loaded from the `Schema:` file path (relative to the
      // declaring file) so the strict JSON Schema lands in the DB registry.
      let contractSchema = null;
      if (schemaPath !== null) {
        try {
          const schemaFile = resolve(source.baseDir ?? ROOT, schemaPath);
          contractSchema = JSON.parse(readFileSync(schemaFile, 'utf8'));
          if (contractSchema === null || typeof contractSchema !== 'object' || Array.isArray(contractSchema)) {
            errors.push({ file, target, message: `Contract schema ${schemaPath} must be a JSON object (JSON Schema).` });
            continue;
          }
        } catch (error) {
          errors.push({ file, target, message: `Contract schema '${schemaPath}' could not be loaded: ${error.message}` });
          continue;
        }
      }

      definitions.push({
        target,
        scope,
        kind,
        status,
        description: descriptionLines.join(' ').trim(),
        dispatch_point: dispatch,
        context_type: contextType,
        source_file: file,
        constant_name: constantName,
        provider: resolvedProvider,
        runtime_tiers: runtimeTiers,
        contract_version: contractVersion ?? DEFAULT_CONTRACT_VERSION,
        contract_schema: contractSchema,
        required_entitlement: requiredEntitlement,
        deprecated_since: deprecatedSince,
      });
    }
  }

  // Duplicate annotations for the same target are a registry error — a target
  // must be defined exactly once (duplicated *unannotated* constants with an
  // already-registered value are tolerated, see lintCoreHooks).
  const seen = new Map();
  for (const def of definitions) {
    if (seen.has(def.target)) {
      errors.push({
        file: def.source_file,
        target: def.target,
        message: `Duplicate annotation — already defined in ${seen.get(def.target)}.`,
      });
    } else {
      seen.set(def.target, def.source_file);
    }
  }

  return { definitions, errors };
}

function isDeclarationLine(line, constantName) {
  if (new RegExp(`(?:export\\s+)?const\\s+${constantName}\\s*=`).test(line)) return true;
  if (new RegExp(`export\\s+\\{[^}]*\\b${constantName}\\b`).test(line)) return true;
  return false;
}

/**
 * Consistency rules over the whole core hook surface (src/ + api/):
 *
 *   1. Every dispatched string literal (getPluginHooks('…'), .target === '…')
 *      must be a registered target — no undocumented dispatch points.
 *   2. Every target annotated as `wired` must be dispatched somewhere: its
 *      constant (or its literal) has to be referenced outside its own
 *      declaration — no "wired" targets that are actually dead.
 *   3. Every hook-shaped constant (`*_HOOK = 'dotted.target'`) must either be
 *      annotated or carry a value that is already registered elsewhere —
 *      no unannotated hook constants.
 */
export function lintCoreHooks(sources, definitions) {
  const issues = [];
  const registered = new Map(definitions.map((d) => [d.target, d]));
  const pluginSlugs = [...new Set(sources.map((s) => s.provider).filter(Boolean))];

  // Rule 1 (namespace ownership): plugin providers may only declare targets
  // prefixed with their own slug; core must never reach into a plugin
  // namespace. Unprefixed targets are core-owned.
  for (const def of definitions) {
    if (def.provider !== 'core') {
      if (!def.target.startsWith(`${def.provider}.`)) {
        issues.push({
          file: def.source_file,
          rule: 'namespace-prefix-violation',
          message: `Provider '${def.provider}' declares target '${def.target}' without the mandatory '${def.provider}.' prefix.`,
        });
      }
    } else {
      for (const slug of pluginSlugs) {
        if (def.target === slug || def.target.startsWith(`${slug}.`)) {
          issues.push({
            file: def.source_file,
            rule: 'namespace-prefix-violation',
            message: `Core target '${def.target}' hijacks the plugin namespace '${slug}.*' — core owns unprefixed / core.* targets.`,
          });
        }
      }
    }
  }

  // Rule 1b — dispatched string literals must be registered targets.
  for (const { file, content } of sources) {
    for (const re of DISPATCH_LITERAL_RES) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(content)) !== null) {
        const literal = match[1];
        if (JS_TYPE_NAME_LITERALS.has(literal)) continue;
        if (!registered.has(literal)) {
          issues.push({
            file,
            rule: 'dispatch-literal-unregistered',
            message: `Dispatch literal '${literal}' is not a registered core hook target — declare it with a "Core hook target:" annotation.`,
          });
        }
      }
    }
  }

  // Rule 2 (dispatch-site verification): every wired target must be
  // dispatched. Core targets must be dispatched within core (src/ + api/);
  // plugin targets within their own provider directory — a provider cannot
  // satisfy its dispatch obligation from another provider's tree.
  for (const def of definitions) {
    if (def.status !== 'wired') continue;
    const searchSources = def.provider === 'core'
      ? sources.filter((s) => !s.provider)
      : sources.filter((s) => s.provider === def.provider);
    let dispatched = false;
    for (const { file, content } of searchSources) {
      const lines = content.split('\n');
      for (const line of lines) {
        if (file === def.source_file && isDeclarationLine(line, def.constant_name)) continue;
        if (/^\s*(\*|\/\/)/.test(line)) continue; // comments don't count as dispatch
        const usesConstant = new RegExp(`\\b${def.constant_name}\\b`).test(line);
        const usesLiteral = new RegExp(`['"]${def.target.replace(/\./g, '\\.')}['"]`).test(line)
          && !/Core hook target:|Hook target:/.test(line);
        if (usesConstant || usesLiteral) { dispatched = true; break; }
      }
      if (dispatched) break;
    }
    if (!dispatched) {
      const scopeHint = def.provider === 'core' ? 'core (src/ + api/)' : `its provider directory (plugins/${def.provider}/)`;
      issues.push({
        file: def.source_file,
        rule: 'wired-target-never-dispatched',
        message: `Target '${def.target}' is annotated as wired but never dispatched in ${scopeHint} — set Status to unwired/declared or add the dispatch point.`,
      });
    }
  }

  // Rule 3 (runtime contract): targets exposed beyond build_time must be
  // declarative (slot/action) and carry a loaded JSON Schema object — an
  // imperative transform/observer callback can never be handed to runtime
  // builders.
  for (const def of definitions) {
    const runtimeTiers = (def.runtime_tiers ?? []).filter((t) => RUNTIME_TIERS.has(t));
    if (runtimeTiers.length === 0) continue;
    if (!['slot', 'action'].includes(def.kind)) {
      issues.push({
        file: def.source_file,
        rule: 'runtime-contract-violation',
        message: `Target '${def.target}' exposes imperative kind '${def.kind}' to runtime tiers (${runtimeTiers.join(', ')}) — only slot/action targets may be runtime-exposed.`,
      });
    }
    if (!def.contract_schema || typeof def.contract_schema !== 'object') {
      issues.push({
        file: def.source_file,
        rule: 'runtime-contract-violation',
        message: `Target '${def.target}' is runtime-exposed (${runtimeTiers.join(', ')}) but has no contract schema — add the "Schema:" line pointing to a JSON Schema file.`,
      });
    }
  }

  // Rule 4 (safe-schema): no forbidden property names, bounded nesting depth.
  for (const def of definitions) {
    if (!def.contract_schema || typeof def.contract_schema !== 'object') continue;
    const visit = (node, path, depth) => {
      if (depth > MAX_SCHEMA_DEPTH) {
        issues.push({
          file: def.source_file,
          rule: 'unsafe-schema',
          message: `Contract schema of '${def.target}' exceeds the nesting limit of ${MAX_SCHEMA_DEPTH} at '${path || '/'}' — unbounded nesting is not allowed.`,
        });
        return;
      }
      if (Array.isArray(node)) {
        node.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
        return;
      }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (FORBIDDEN_SCHEMA_KEYS.has(key.toLowerCase())) {
            issues.push({
              file: def.source_file,
              rule: 'unsafe-schema',
              message: `Contract schema of '${def.target}' contains forbidden key '${key}' at '${path || '/'}'.`,
            });
          }
          visit(value, path ? `${path}.${key}` : key, depth + 1);
        }
      }
    };
    visit(def.contract_schema, '', 1);
  }

  // Rule 1c — no unannotated hook-shaped constants (duplicated constants of
  // already-registered targets are tolerated).
  for (const { file, content } of sources) {
    HOOK_CONST_RE.lastIndex = 0;
    let match;
    while ((match = HOOK_CONST_RE.exec(content)) !== null) {
      const [, constantName, value] = match;
      if (registered.has(value)) continue;
      issues.push({
        file,
        rule: 'hook-constant-unannotated',
        message: `Hook constant '${constantName}' = '${value}' is not annotated with a "Core hook target:" block.`,
      });
    }
  }

  return issues;
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Idempotent sync of registry rows into public.core_hooks, in ONE
 * transaction: upsert every parsed target (with provider / runtime tier /
 * contract columns), then prune stale rows strictly scoped to the providers
 * present in the current build — syncing one plugin can never wipe another
 * provider's rows.
 *
 * @param definitions parsed registry rows
 * @param activeProviders providers present in this build (default: derived
 *   from the parsed definitions; pass discoverPluginSlugs() + 'core' so a
 *   plugin whose annotations were all removed still gets pruned)
 */
export function buildCoreHooksUpsertSql(definitions, activeProviders = null) {
  const rows = definitions.map((d) => [
    sqlQuote(d.target),
    sqlQuote(d.scope),
    sqlQuote(d.kind),
    sqlQuote(d.status),
    sqlQuote(d.description),
    sqlQuote(d.dispatch_point),
    d.context_type ? sqlQuote(d.context_type) : 'NULL',
    sqlQuote(d.source_file),
    sqlQuote(d.provider ?? 'core'),
    `ARRAY[${(d.runtime_tiers ?? ['build_time']).map((t) => sqlQuote(t)).join(', ')}]::text[]`,
    sqlQuote(d.contract_version ?? '1.0.0'),
    d.contract_schema ? `${sqlQuote(JSON.stringify(d.contract_schema))}::jsonb` : 'NULL',
    d.required_entitlement ? sqlQuote(d.required_entitlement) : 'NULL',
    d.deprecated_since ? sqlQuote(d.deprecated_since) : 'NULL',
  ].join(', '));

  const providers = (activeProviders ?? [...new Set(definitions.map((d) => d.provider ?? 'core'))])
    .map((p) => sqlQuote(p));
  const targets = definitions.map((d) => sqlQuote(d.target));

  const insert = definitions.length > 0
    ? `INSERT INTO public.core_hooks (target, scope, kind, status, description, dispatch_point, context_type, source_file, provider, runtime_tiers, contract_version, contract_schema, required_entitlement, deprecated_since)
VALUES
${rows.map((r) => `  (${r})`).join(',\n')}
ON CONFLICT (target) DO UPDATE SET
  scope = EXCLUDED.scope,
  kind = EXCLUDED.kind,
  status = EXCLUDED.status,
  description = EXCLUDED.description,
  dispatch_point = EXCLUDED.dispatch_point,
  context_type = EXCLUDED.context_type,
  source_file = EXCLUDED.source_file,
  provider = EXCLUDED.provider,
  runtime_tiers = EXCLUDED.runtime_tiers,
  contract_version = EXCLUDED.contract_version,
  contract_schema = EXCLUDED.contract_schema,
  required_entitlement = EXCLUDED.required_entitlement,
  deprecated_since = EXCLUDED.deprecated_since,
  updated_at = now();`
    : '-- no targets parsed from code';

  // Per-provider pruning: only rows OWNED by providers present in this build
  // are candidates; a provider's rows survive another provider's sync. When
  // no providers are active at all, the no-op transaction touches nothing.
  const deleteStatement = providers.length > 0
    ? `DELETE FROM public.core_hooks
WHERE provider = ANY(ARRAY[${providers.join(', ')}])
${targets.length > 0 ? `  AND target <> ALL(ARRAY[${targets.join(', ')}])` : ''};`
    : '-- no providers active — nothing to prune';

  return `BEGIN;
${insert}
${deleteStatement}
COMMIT;`;
}

/**
 * Breaking-change guard (plan §3 rule 5): a modified contract_schema without
 * a contract_version bump would silently break existing tenant Tier 1/2
 * plugins. Semantic JSON comparison (key order irrelevant).
 */
export function detectBreakingContractChanges(definitions, dbRows) {
  const violations = [];
  const byTarget = new Map(dbRows.map((r) => [r.target, r]));

  for (const def of definitions) {
    if (!def.contract_schema) continue;
    const row = byTarget.get(def.target);
    if (!row || !row.contract_schema) continue;
    if (canonicalJson(row.contract_schema) !== canonicalJson(def.contract_schema)
        && (row.contract_version ?? '') === (def.contract_version ?? '')) {
      violations.push(
        `breaking change on ${def.target}: contract_schema changed while contract_version stayed '${def.contract_version}' — bump the version (db: '${row.contract_version ?? ''}').`
      );
    }
  }
  return violations;
}

/** Key-order-insensitive JSON canonicalization. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Compare code-parsed definitions against the database rows.
 * Returns a list of human-readable drift findings (empty = consistent).
 */
export function diffCoreHooksRegistry(definitions, dbRows) {
  const drift = [];
  const byTarget = new Map(dbRows.map((r) => [r.target, r]));
  const codeTargets = new Set(definitions.map((d) => d.target));

  for (const def of definitions) {
    const row = byTarget.get(def.target);
    if (!row) {
      drift.push(`missing in database: ${def.target} (${def.source_file})`);
      continue;
    }
    const comparable = {
      scope: def.scope,
      kind: def.kind,
      status: def.status,
      description: def.description,
      dispatch_point: def.dispatch_point,
      context_type: def.context_type,
      source_file: def.source_file,
      provider: def.provider ?? 'core',
      runtime_tiers: (def.runtime_tiers ?? ['build_time']).slice().sort().join(','),
      contract_version: def.contract_version ?? '1.0.0',
      contract_schema: def.contract_schema ? canonicalJson(def.contract_schema) : null,
      required_entitlement: def.required_entitlement ?? null,
      deprecated_since: def.deprecated_since ?? null,
    };
    for (const [field, expected] of Object.entries(comparable)) {
      let actual = row[field] ?? null;
      if (field === 'runtime_tiers' && Array.isArray(actual)) actual = actual.slice().sort().join(',');
      if (field === 'contract_schema' && actual && typeof actual === 'object') actual = canonicalJson(actual);
      const normalizedExpected = expected === undefined ? null : expected;
      if ((actual ?? null) !== (normalizedExpected ?? null)) {
        drift.push(`field drift on ${def.target}.${field}: database='${actual ?? ''}' code='${normalizedExpected ?? ''}'`);
      }
    }
  }

  for (const row of dbRows) {
    if (!codeTargets.has(row.target)) {
      drift.push(`stale database row: ${row.target} (no longer defined in code)`);
    }
  }

  return drift;
}

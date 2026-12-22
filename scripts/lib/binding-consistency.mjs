/**
 * scripts/lib/binding-consistency.mjs
 *
 * Dynamic consistency audit for the plugin binding pipeline (BIPS).
 * One function, run at the end of install / provision / update flows:
 * every moving part is checked against every other, and each non-converged
 * state comes with the exact command that fixes it — zero documentation
 * consulting, zero manual drift adjudication.
 *
 * Checks (pure — no API calls, no fs):
 *   1. intents-valid      — manifests validate (kinds, purposes, scopes, conflicts)
 *   2. provisioned        — every provisionable intent has a ledger instance id
 *   3. secrets-resolved   — every Secrets Store link intent has a resolved store
 *   4. ledger-fresh       — ledger rows match current resolutions (worker rename,
 *                           purpose rename, plugin removal)
 *   5. config-synced      — the generated wrangler.jsonc reflects the resolved
 *                           intents (detects "provisioned but not rebuilt" and
 *                           hand-edited config)
 *   6. no-legacy          — no plugin still on deprecated wrangler_bindings
 *   7. secrets-exist      — every linked secret VALUE exists in its store
 *                           (opt-in: requires the caller to pre-fetch the
 *                           inventory via fetchSecretStoreInventory; a missing
 *                           value is a GUARANTEED deploy failure — wrangler
 *                           aborts with Cloudflare error 10182 — so it is
 *                           fatal, not a warning)
 *   8. queues-exist       — every queue referenced by a producer/consumer
 *                           exists in the account (opt-in: pre-fetched via
 *                           fetchQueueInventory; queues are account-global and
 *                           deploy aborts on unknown references — fatal).
 *                           Names are expected to follow the BIPS convention
 *                           `{worker-name}--{owner}--{purpose}` (e.g.
 *                           `specy-dev--core--edge-sync`); the remediation
 *                           command always names the expected queue.
 */

import {
  collectPluginIntents,
  readWorkerName,
  readCoreSecretsStoreId,
  listUnprovisionedIntents,
  PROVISIONABLE_KINDS,
} from './binding-intents.mjs';

/**
 * Audit the full binding pipeline for the current deployment.
 *
 * @param {{ plugins: {id, dirName, manifest}[], wranglerJsoncPath: string, ledger: object|null, config?: object|null, existingSecrets?: Record<string, string[]>|null }} input
 *   `config` = pre-parsed wrangler.jsonc (optional — parsed internally when omitted).
 *   `existingSecrets` = pre-fetched Secrets Store inventory (store_id → secret
 *   names), fetched by the caller when a CF token is available; when omitted
 *   the secrets-exist check is skipped entirely (no regression for callers
 *   without API access).
 *   `existingQueueNames` = pre-fetched Cloudflare Queues names for the
 *   account; when omitted the queues-exist check is skipped entirely.
 *   `REPLACE_WITH*` placeholders (fresh unconfigured clones) are ignored.
 * @returns {{ consistent: boolean, workerName: string, mode: string, checks: object[] }}
 *   checks: [{ id, title, state: 'ok'|'converged'|'pending'|'error', detail, items?: [{label, state, detail, command}] }]
 */
export function auditBindingConsistency({ plugins, wranglerJsoncPath, ledger, config = null, existingSecrets = null, existingQueueNames = null }) {
  const { mode, resolvedIntents, errors, warnings } = collectPluginIntents(plugins, {
    wranglerJsoncPath,
    ledger,
  });

  const checks = [];
  let workerName = 'specy';

  // ── 1. Manifest / intent validity (hard error — build would fail) ──
  checks.push({
    id: 'intents-valid',
    title: 'Manifest intents',
    state: errors.length === 0 ? 'ok' : 'error',
    detail: errors.length === 0
      ? `${resolvedIntents.length} intent(s) from ${new Set(resolvedIntents.map((i) => i.pluginId)).size} plugin(s) validate`
      : `${errors.length} validation error(s)`,
    items: errors.map((e) => ({ label: e, state: 'error', detail: 'fix the manifest — the build aborts until this is resolved', command: null })),
  });

  if (mode === 'none' || mode === 'legacy') {
    const legacyPlugins = plugins.filter((p) => p.manifest?.wrangler_bindings && !p.manifest?.wrangler_intents);
    checks.push({
      id: 'no-legacy',
      title: 'Legacy bindings',
      state: legacyPlugins.length ? 'pending' : 'ok',
      detail: legacyPlugins.length
        ? `${legacyPlugins.length} plugin(s) on deprecated wrangler_bindings — injected verbatim, no per-environment isolation`
        : 'no legacy declarations in use',
      items: legacyPlugins.map((p) => ({
        label: `${p.id}: uses wrangler_bindings`,
        state: 'pending',
        detail: 'migrate to wrangler_intents for per-environment instances (see specs/platform/binding-management.md §9)',
        command: null,
      })),
    });
    return { consistent: errors.length === 0, workerName, mode, checks };
  }

  // ── Worker name from the generated config (fall back to reader) ──
  workerName = config?.name ?? 'specy';

  // ── 2. Provisioning completeness ──
  const provisionable = resolvedIntents.filter((i) => PROVISIONABLE_KINDS.includes(i.kind));
  const unprovisioned = provisionable.filter((i) => !i.instanceId);
  checks.push({
    id: 'provisioned',
    title: 'Provisioned instances',
    state: unprovisioned.length === 0 ? 'converged' : 'pending',
    detail: unprovisioned.length === 0
      ? `${provisionable.length}/${provisionable.length} provisioned for '${workerName}'`
      : `${provisionable.length - unprovisioned.length}/${provisionable.length} provisioned`,
    items: provisionable.map((i) => ({
      label: `${i.kind}: ${i.resolvedName}`,
      state: i.instanceId ? 'converged' : 'pending',
      detail: i.instanceId ? 'in ledger' : 'not provisioned',
      command: i.instanceId ? null : 'npm run bindings:provision',
    })),
  });

  // ── 3. Secrets Store resolution ──
  const secretIntents = resolvedIntents.filter((i) => i.kind === 'secrets_store_secrets');
  const unresolvedSecrets = secretIntents.filter((i) => !i.config.store_id);
  checks.push({
    id: 'secrets-resolved',
    title: 'Secrets Store links',
    state: unresolvedSecrets.length === 0 ? 'converged' : 'pending',
    detail: secretIntents.length === 0
      ? 'no secret link intents'
      : `${secretIntents.length - unresolvedSecrets.length}/${secretIntents.length} resolved`,
    items: secretIntents.map((i) => ({
      label: `${i.config.secret_name} (${i.binding})`,
      state: i.config.store_id ? 'converged' : 'pending',
      detail: i.config.store_id ? 'store resolved' : 'no SECRETS_STORE_ID in core vars and no store_id in the intent',
      command: i.config.store_id ? null : 'npm run setup  (or declare store_id in the intent)',
    })),
  });

  // ── 3b. Secret value existence (opt-in, fatal — prevents CF error 10182 at deploy) ──
  if (existingSecrets) {
    const resolvableSecretIntents = secretIntents.filter((i) => i.config.store_id);
    const missingSecrets = resolvableSecretIntents.filter(
      (i) => !(existingSecrets[i.config.store_id] ?? []).includes(i.config.secret_name),
    );
    checks.push({
      id: 'secrets-exist',
      title: 'Secrets Store values',
      state: missingSecrets.length === 0 ? 'converged' : 'error',
      detail: resolvableSecretIntents.length === 0
        ? 'no resolvable secret link intents'
        : missingSecrets.length === 0
          ? `${resolvableSecretIntents.length}/${resolvableSecretIntents.length} secret value(s) found in their stores`
          : `${missingSecrets.length} of ${resolvableSecretIntents.length} secret link(s) reference a value that does NOT exist — wrangler deploy would abort with error 10182`,
      items: missingSecrets.map((i) => ({
        label: `${i.config.secret_name} (${i.binding}) — not found in store ${i.config.store_id}`,
        state: 'error',
        detail: 'the binding link exists but the secret value was never created (or was deleted) — deploy aborts at Cloudflare until the value exists',
        command: `npx wrangler secrets-store secret create ${i.config.store_id} --name ${i.config.secret_name} --scopes workers --remote  (or create it in the dashboard; rotate anytime — replacement propagates without redeploy)`,
      })),
    });
  }

  // ── 3c. Queue existence (opt-in, fatal — deploy aborts on unknown queue references) ──
  if (existingQueueNames) {
    const referencedQueues = new Set();
    const addQueue = (name) => {
      // Unconfigured placeholders (fresh clones without setup) are never
      // reported — they are the setup wizard's job, not a deploy blocker.
      if (typeof name === 'string' && name && !name.startsWith('REPLACE_WITH')) referencedQueues.add(name);
    };
    for (const producer of (config?.queues?.producers ?? [])) addQueue(producer?.queue);
    for (const consumer of (config?.queues?.consumers ?? [])) addQueue(consumer?.queue);
    for (const intent of resolvedIntents) {
      if (intent.kind === 'queues') addQueue(intent.resolvedName ?? intent.config?.queue);
    }
    const missingQueues = [...referencedQueues].filter((name) => !existingQueueNames.includes(name));
    checks.push({
      id: 'queues-exist',
      title: 'Queues',
      state: missingQueues.length === 0 ? 'converged' : 'error',
      detail: referencedQueues.size === 0
        ? 'no queue references'
        : missingQueues.length === 0
          ? `${referencedQueues.size}/${referencedQueues.size} queue(s) found in the account`
          : `${missingQueues.length} of ${referencedQueues.size} referenced queue(s) do NOT exist — wrangler deploy would abort`,
      items: missingQueues.map((name) => ({
        label: `queue ${name} — not found in this Cloudflare account`,
        state: 'error',
        detail: 'deploy validates queue references against the account — create the queue (names follow `{worker-name}--{owner}--{purpose}`)',
        command: `npx wrangler queues create ${name}`,
      })),
    });
  }

  // ── 4. Ledger freshness (stale/orphan detection) ──
  const ledgerRows = Array.isArray(ledger?.resources) ? ledger.resources : [];
  const intentKey = (i) => `${i.plugin_id ?? i.pluginId}::${i.kind}::${i.purpose}`;
  const intentKeys = new Set(resolvedIntents.map((i) => intentKey(i)));
  const staleRows = ledgerRows.filter((r) => !intentKeys.has(intentKey(r)));
  const envMismatch = ledger?.environment && workerName && ledger.environment !== workerName;
  checks.push({
    id: 'ledger-fresh',
    title: 'Resource ledger',
    state: staleRows.length === 0 && !envMismatch ? 'converged' : 'pending',
    detail: staleRows.length === 0
      ? envMismatch
        ? `environment mismatch: ledger '${ledger.environment}' vs current '${workerName}'`
        : `${ledgerRows.length} row(s) match current resolutions`
      : `${staleRows.length} stale row(s)`,
    items: [
      ...(envMismatch ? [{
        label: `ledger environment '${ledger.environment}' ≠ current environment '${workerName}'`,
        state: 'pending',
        detail: 'the ledger was written by a different deployment — re-provision to rebuild it for this one',
        command: 'npm run bindings:provision',
      }] : []),
      ...staleRows.map((r) => ({
        label: `${r.kind}: ${r.resolved_name} (${r.plugin_id})`,
        state: 'pending',
        detail: r.plugin_id && plugins.some((p) => p.id === r.plugin_id)
          ? 'declaration changed (purpose/scope/kind) — the cloud instance is now orphaned'
          : 'plugin no longer installed — cloud instance is orphaned',
        command: `npm run bindings:provision -- --teardown ${r.plugin_id}`,
      })),
    ],
  });

  // ── 5. Generated config sync (only when config was provided) ──
  if (config) {
    const mismatches = [];

    const localQueues = new Set((config.queues?.producers ?? []).map((p) => p.queue));
    for (const i of provisionable.filter((k) => k.kind === 'queues')) {
      if (!localQueues.has(i.resolvedName)) {
        mismatches.push({
          label: `queue ${i.resolvedName}`,
          state: 'pending',
          detail: i.instanceId ? 'provisioned but the generated config does not reference it — rebuild' : 'not provisioned and not referenced',
          command: 'npm run build',
        });
      }
    }

    const localKv = new Map((config.kv_namespaces ?? []).map((k) => [k.binding, k.namespace_id]));
    for (const i of provisionable.filter((k) => k.kind === 'kv_namespaces')) {
      const expected = localKv.get(i.binding);
      if (!expected) {
        mismatches.push({
          label: `kv ${i.binding}`,
          state: 'pending',
          detail: i.instanceId ? 'provisioned but missing from the generated config — rebuild' : 'not provisioned',
          command: i.instanceId ? 'npm run build' : 'npm run bindings:provision',
        });
      } else if (i.instanceId && expected !== i.instanceId) {
        mismatches.push({
          label: `kv ${i.binding}`,
          state: 'error',
          detail: `config has namespace_id ${expected} but the ledger says ${i.instanceId} — do not hand-edit; rebuild`,
          command: 'npm run build',
        });
      }
    }

    const localSecrets = new Set((config.secrets_store_secrets ?? []).map((s) => s.binding));
    for (const i of secretIntents) {
      if (i.config.store_id && !localSecrets.has(i.binding)) {
        mismatches.push({
          label: `secret ${i.binding}`,
          state: 'pending',
          detail: 'resolved but missing from the generated config — rebuild',
          command: 'npm run build',
        });
      }
    }

    const localAi = config.ai?.binding ?? null;
    for (const i of resolvedIntents.filter((k) => k.kind === 'ai')) {
      if (localAi !== i.binding) {
        mismatches.push({
          label: `ai ${i.binding}`,
          state: 'pending',
          detail: localAi ? `generated config declares "${localAi}"` : 'missing from the generated config — rebuild',
          command: 'npm run build',
        });
      }
    }

    checks.push({
      id: 'config-synced',
      title: 'Generated wrangler.jsonc',
      state: mismatches.length === 0 ? 'converged' : 'pending',
      detail: mismatches.length === 0
        ? 'reflects all resolved intents and provisioned ids'
        : `${mismatches.length} entry(ies) out of sync`,
      items: mismatches,
    });
  }

  const consistent = checks.every((c) => c.state !== 'error' && c.state !== 'pending');
  return { consistent, workerName, mode, checks, warnings };
}

// ─── Report printer (shared by install / provision / update flows) ───────────

/**
 * Print the audit as a compact, icon-classified report.
 * @returns {{ pendingCommands: Map<string, string[]>, allClear: boolean }}
 */
export function printBindingAuditReport(audit, { log = console.log } = {}) {
  const pendingCommands = new Map(); // command → labels

  for (const check of audit.checks) {
    const icon = check.state === 'ok' || check.state === 'converged'
      ? '\x1b[32mv\x1b[0m'
      : check.state === 'error' ? '\x1b[31mx\x1b[0m' : '\x1b[33m!\x1b[0m';
    log(`${icon}  ${check.title}: ${check.detail}`);

    const items = (check.items ?? []).filter((it) => it.state !== 'converged' && it.state !== 'ok');
    for (const item of items) {
      const itemIcon = item.state === 'error' ? '\x1b[31mx\x1b[0m' : '\x1b[33m!\x1b[0m';
      log(`     ${itemIcon} ${item.label} — ${item.detail}`);
      if (item.command) {
        if (!pendingCommands.has(item.command)) pendingCommands.set(item.command, []);
        pendingCommands.get(item.command).push(item.label);
      }
    }
  }

  return { pendingCommands, allClear: audit.consistent };
}

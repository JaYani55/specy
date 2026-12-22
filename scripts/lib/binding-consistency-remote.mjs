/**
 * scripts/lib/binding-consistency-remote.mjs
 *
 * Remote drift check as a callable step — shared by update.mjs (pre-deploy)
 * and provision-bindings.mjs (--check-remote). Fetches the live Worker's
 * bindings and diffs them against the generated wrangler.jsonc.
 *
 * Non-interactive by design: a deploy is convergent (local config is the
 * source of truth), so the check exists to REMOVE surprises from the wrangler
 * prompt, not to gatekeep it. Fails soft — any API problem degrades to
 * "skipped" with the reason.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { parseJsoncConfig } from './wrangler-config.mjs';
import {
  cfApi,
  fetchRemoteBindings,
  normalizeRemoteBinding,
  normalizeLocalBindings,
  diffBindings,
} from './binding-provisioner.mjs';

/**
 * Fetch the secret-name inventory for the given Secrets Store ids.
 * Used by the deploy-time binding audit (check `secrets-exist`): a binding
 * link whose secret VALUE is missing aborts wrangler with Cloudflare error
 * 10182, so existence must be verified before deploy.
 *
 * @param {{ token: string, accountId: string, storeIds: string[] }} opts
 * @returns {Promise<{ inventory: Record<string, string[]>, error: string | null }>
 *   inventory: store_id → existing secret names; error: null on full success,
 *   a message when a store could not be read (its key is absent from the map).
 */
export async function fetchSecretStoreInventory({ token, accountId, storeIds }) {
  const inventory = {};
  let firstError = null;
  for (const storeId of [...new Set(storeIds)].filter(Boolean)) {
    const list = await cfApi(token, accountId, `/secrets_store/stores/${storeId}/secrets`);
    if (list.ok) {
      const secrets = Array.isArray(list.body?.result) ? list.body.result : [];
      inventory[storeId] = secrets.map((s) => s.name).filter(Boolean);
    } else if (!firstError) {
      firstError = `Secrets Store "${storeId}" is not readable`;
    }
  }
  return { inventory, error: firstError };
}

/**
 * Fetch the queue-name inventory for the account (Cloudflare Queues are
 * account-global). Used by the deploy-time binding audit (check
 * `queues-exist`): a queues producer/consumer referencing a queue that does
 * not exist aborts wrangler deploy, so existence must be verified before
 * deploy.
 *
 * @param {{ token: string, accountId: string }} opts
 * @returns {Promise<{ queues: string[], error: string | null }>} queue NAMES
 */
export async function fetchQueueInventory({ token, accountId }) {
  try {
    const list = await cfApi(token, accountId, '/queues');
    if (!list.ok) {
      return { queues: [], error: `Cloudflare Queues are not readable: ${list.body?.errors?.[0]?.message ?? `HTTP ${list.status}`}` };
    }
    const queues = Array.isArray(list.body?.result)
      ? list.body.result.map((q) => q.queue_name ?? q.name).filter(Boolean)
      : [];
    return { queues, error: null };
  } catch (error) {
    return { queues: [], error: error instanceof Error ? error.message : 'Queues list failed' };
  }
}

/**
 * Resolve the Cloudflare credentials for pre-deploy checks, lazily and
 * non-interactively (env vars first, then .env). Returns nulls when no
 * credentials are available — callers degrade gracefully.
 * @returns {Promise<{ token: string | null, accountId: string | null }>}
 */
export async function resolveCloudflareCredentials({ wranglerJsoncPath = null, config = null } = {}) {
  const { loadDotEnv } = await import('./env.mjs');
  const env = loadDotEnv();
  const token = process.env.CF_API_TOKEN
    ?? process.env.CLOUDFLARE_API_TOKEN
    ?? env['CF_API_TOKEN']
    ?? env['CLOUDFLARE_API_TOKEN']
    ?? null;

  let accountId = null;
  if (config) {
    const top = typeof config.account_id === 'string' ? config.account_id : null;
    const varId = typeof config.vars?.CF_ACCOUNT_ID === 'string' ? config.vars.CF_ACCOUNT_ID : null;
    accountId = top && !top.startsWith('REPLACE_') ? top : (varId && !varId.startsWith('REPLACE_') ? varId : null);
  } else if (wranglerJsoncPath && existsSync(wranglerJsoncPath)) {
    const raw = readFileSync(wranglerJsoncPath, 'utf8');
    const top = /"account_id"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ?? null;
    const varId = /"CF_ACCOUNT_ID"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ?? null;
    accountId = top && !top.startsWith('REPLACE_') ? top : (varId && !varId.startsWith('REPLACE_') ? varId : null);
  }

  return { token, accountId };
}

/**
 * Run the remote drift check.
 * @param {{ ROOT: string, wranglerJsoncPath?: string, token?: string, accountId?: string, log?: (m: string) => void, warn?: (m: string) => void }} opts
 * @returns {{ drifted: boolean, added: number, removed: number, changed: number, same: number } | { skipped: true, reason: string }}
 */
export async function runRemoteDriftCheck({
  ROOT,
  wranglerJsoncPath = join(ROOT, 'wrangler.jsonc'),
  token = null,
  accountId = null,
  log = console.log,
  warn = console.warn,
}) {
  // Resolve token/account lazily — the check degrades gracefully without them.
  let resolvedToken = token;
  let resolvedAccount = accountId;
  if (!resolvedToken || !resolvedAccount) {
    if (!wranglerJsoncPath || !existsSync(wranglerJsoncPath)) {
      return { skipped: true, reason: 'no generated wrangler.jsonc' };
    }
    const resolved = await resolveCloudflareCredentials({ wranglerJsoncPath });
    resolvedToken = resolvedToken ?? resolved.token;
    resolvedAccount = resolvedAccount ?? resolved.accountId;
  }

  if (!resolvedToken || !resolvedAccount) {
    return { skipped: true, reason: 'no CF_API_TOKEN / account id available' };
  }

  const config = parseJsoncConfig(existsSync(wranglerJsoncPath) ? readFileSync(wranglerJsoncPath, 'utf8') : null);
  if (!config) return { skipped: true, reason: 'wrangler.jsonc unparseable' };
  const workerName = config.name ?? 'specy';

  const { ok, bindings: remoteRaw, error } = await fetchRemoteBindings({ token: resolvedToken, accountId: resolvedAccount, workerName });
  if (!ok) return { skipped: true, reason: `remote settings unreadable: ${error}` };

  const local = normalizeLocalBindings(config);
  const remote = remoteRaw.map(normalizeRemoteBinding).filter(Boolean);
  const { added, removed, changed, same } = diffBindings(local, remote);

  if (added.length === 0 && removed.length === 0 && changed.length === 0) {
    log(`Remote drift: none — ${same.length} binding(s) converged with the live Worker.`);
    return { added: 0, removed: 0, changed: 0, same: same.length };
  }

  const R = '\x1b[31m', Y = '\x1b[33m', G = '\x1b[32m', B = '\x1b[1m', X = '\x1b[0m';
  for (const b of added) {
    log(`${G}+${X} ${b.kind} ${B}${b.binding}${X} → ${b.target} — deploy will ADD`);
  }
  for (const c of changed) {
    log(`${Y}~${X} ${c.kind} ${B}${c.binding}${X} — local: ${c.localTarget} | remote: ${c.remoteTarget} — deploy will CHANGE`);
  }
  for (const b of removed) {
    log(`${R}-${X} ${b.kind} ${B}${b.binding}${X} → ${b.target} — deploy will REMOVE (review: dashboard-side change?)`);
  }
  log(`Drift: ${added.length} added, ${removed.length} removed, ${changed.length} changed, ${same.length} converged. Local generated config is the source of truth.`);

  return { added: added.length, removed: removed.length, changed: changed.length, same: same.length };
}

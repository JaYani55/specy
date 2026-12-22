# 2026-12-22 — Binding audit: Secrets Store value-existence + queue-existence gate

## Summary

A `wrangler deploy` failed with Cloudflare error **10182** ("Secrets Store
binding … references secret … which were not found") even though the
pre-deploy binding-consistency audit reported "Secrets Store links: 6/6
resolved". Root cause: the audit's `secrets-resolved` check only verifies
that a secret link intent **has a resolved store** — not that the secret
**value** exists in the store. A linked-but-valueless secret passes the
audit and then deterministically aborts at deploy time.

The deploy-time consistency audit (`scripts/deploy.mjs` → `auditBindingConsistency`)
now verifies secret **value existence** and **queue existence** when
Cloudflare credentials are available and aborts before wrangler with the
exact remediation command (including the expected resource name — e.g.
`npx wrangler queues create specy-dev--core--edge-sync`).

## Files Changed

- `scripts/lib/binding-consistency.mjs` — new opt-in audit check
  `secrets-exist` (check 7): given a pre-fetched secret inventory
  (`existingSecrets`: `store_id → secret names`), every
  `secrets_store_secrets` intent with a resolved store must find its
  `secret_name` in that inventory; a miss is state **`error`** (fatal —
  10182 is a guaranteed deploy failure) with the
  `npx wrangler secrets-store secret create <STORE_ID> --name <SECRET>
  --scopes workers --remote` remediation command (dashboard alternative
  noted). When no inventory is supplied the check is skipped entirely —
  no behavior change for callers without API access (audit stays pure/sync).
- `scripts/lib/binding-consistency-remote.mjs` — new exports:
  - `fetchSecretStoreInventory({ token, accountId, storeIds })` — one
    Secrets Store list call per distinct store; returns
    `{ inventory, error }` (unreadable stores are simply absent from the map).
  - `fetchQueueInventory({ token, accountId })` — account-wide queue-name
    list (queues are account-global) for the `queues-exist` check.
  - `resolveCloudflareCredentials({ wranglerJsoncPath?, config? })` — the
    lazy env/.env token + account-id resolution, refactored out of
    `runRemoteDriftCheck` (which now reuses it — no behavior change).
- `scripts/deploy.mjs` — before the audit, best-effort (parallel): resolve CF
  credentials (env `CF_API_TOKEN`/`CLOUDFLARE_API_TOKEN` or `.env`; account
  id from the generated `wrangler.jsonc`), fetch the secret inventory for
  every store referenced by the **generated** config's `secrets_store_secrets`
  entries, and fetch the account queue inventory — both passed into the
  audit. Missing credentials → checks silently skipped (pre-gate behavior).
  Credential/API errors degrade to a warning, never to a false failure.
- `api/lib/queueEvents.ts` — `enqueueCoreQueueMessage` now returns `boolean`
  (sent or not) so caller-facing surfaces fail gracefully.
- `plugins/pluradash/api/edgeDb.ts` — manual sync returns `503` with German
  copy when the edge-sync queue is unreachable (instead of falsely reporting
  success); the deploy-time `queues-exist` check names the expected queue.

## Impact Analysis

- **Database**: none.
- **Runtime**: none (tooling only).
- **API surface**: none. The deploy gate becomes stricter only when CF
  credentials are present in the environment: `npm run deploy` now aborts
  before wrangler with a per-secret error item naming the missing value and
  its `create` command, instead of failing later with the raw 10182 error.

## Verification

- `tests/bindingConsistency.test.mjs` — 3 new tests (12 total in file):
  missing secret → `error` state + exact create command + `consistent: false`;
  all values present → converged + consistent; inventory omitted → check
  absent (no regression). Full `npm test`: 854 pass / 0 fail.
- Live repro of the original failure mode: a fresh `secrets_store_secrets`
  intent without a created store value now blocks `npm run deploy` with a
  readable remediation instead of wrangler's error 10182.

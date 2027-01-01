# pluracon-workers approval screen (super-admin dashboard UI)

## Summary

Implemented the German dashboard approval UI that closes the independent-review handoff for the `pluracon-workers` deploy path:

- **Core (generic control plane):** `GET /api/deploy-executions/awaiting-approval` — reviewer-gated (root console session + `super-admin`), cross-project queue of executions in `awaiting_approval` with a safe project label join and an optional `targetKey` filter. No provider logic; artifact inspection and decisions remain on the existing per-execution reviewer routes. `SupabaseDeployExecutionStore.listAwaitingApprovalExecutions()` (and the in-memory test store) back it.
- **PluraDash plugin:** new `/admin/deploy-approvals` page (also mounted at `/plugins/pluradash/admin/deploy-approvals`) plus the sidebar entry **"Deployment-Freigaben"** — both `requiredRole: 'super-admin'`. The screen lists awaiting executions grouped with status/target/kind/attempt badges, the three exact hashes (copyable), the review window, and a "Prüfen" expansion that fetches the compiled receipt (API origin, bindings, generated-input count) and the artifact manifest (entry module, module/asset counts, compatibility flags) and offers authenticated downloads of `bundle.zip` / `review-source.zip`.
  - **Approve interaction** is hash-bound: three reviewed-hash fields (pre-filled with the execution's hashes, editable), a mandatory confirmation checkbox ("Ich habe die Review-Archive geprüft …"), optional note and checklist version, then `POST /approve` — the provider policy (`super-admin-hash-review-v1`) re-checks the hashes server-side.
  - **Reject** requires a reason and calls `POST /reject`.
  - Actions render **only for `publicTargetKey === 'pluracon-workers'`**; other deploy paths appear read-only with a pointer that no generic surface exists for them.
- This removes the "German dashboard approval UI is not yet implemented" gap for the exercised path; the CLI still cannot self-approve.

## Files Added (Core)

- `tests/deployApprovalSurface.test.mjs`
- `specs/changes/2026-12-31-pluracon-workers-approval-ui.md`

## Files Changed (Core)

- `api/lib/deployExecutionStore.ts` — `listAwaitingApprovalExecutions()` (Supabase + in-memory stores), safe project-label join.
- `api/routes/deployExecutions.ts` — the awaiting-approval queue route (registered before parameterized reviewer routes).
- `specs/agents/producer-cli.md`, `specs/agents/AGENT-DEV-README.md` — approval UI status updated (package copy refreshed byte-identical).

## Files Added/Changed (PluraDash plugin — separate repository)

- `src/pages/admin/DeployApprovalsPage.tsx` (new), `src/services/deployApprovalService.ts` (new), `src/index.tsx` (route + sidebar registration, `ShieldCheck` icon).
- `tests/ui/deployApprovalsPage.test.tsx` (4 tests: review details, hash-gated approve payload, read-only other paths, reject with required reason).

## Impact analysis

- **Database:** none (no migration; the queue reads the existing execution ledger).
- **Runtime:** one additive read-only Core route behind the super-admin gate; no behavior change to existing reviewer routes.
- **API surface:** `GET /api/deploy-executions/awaiting-approval` additive; response carries `safeExecution` fields plus `projectId`/`projectLabel` — no secrets (no tokens, notes of prior approvals only via existing routes).

## Verification

- Core: `npm run typecheck` exit 0; `npm run typecheck:api` clean outside known plugin diagnostics; `npm test` **1030/1030 passed** (4 new wiring-contract tests: reviewer gate, targetKey filter, no vendor branches, safe projection, plugin page/registration scoping).
- Full production build passed; `npm run test:ui` **49/49 passed**.
- PluraDash: **166/166 passed**, including the new approval-screen component tests.
- Live use: the current Field Notes execution `82c5a81b-028a-40a9-a3a7-9e90a3dd4767` (awaiting approval) can be approved through the new screen once the plugin build is deployed.

# Producer deployment review hardening

## Summary

The Field Notes producer pilot exercised the real compile → build → upload → review → approve → queue → readback path. It exposed deployment-state, archive, Workflow, provider, and runtime-configuration defects. This record covers the Core corrections and their live development verification.

No community/content tables, arbitrary SQL endpoints, manual Cloudflare resource bindings, or direct Wrangler edits were added. Field Notes guestbook profiles, comments, registrations, and OAuth state remain application-owned D1 data.

## Files Added

- `api/lib/projectRuntimeConfig.ts`
- `migrations/202612300005_deploy_execution_review_window.sql`
- `migrations/202612300006_deploy_bundle_artifact_identity.sql`
- `migrations/202612300007_deploy_recovery_checkpoints.sql`
- `migrations/202612300008_deploy_checkpoint_evidence_conflicts.sql`
- `migrations/202612300009_compilation_receipt_idempotency.sql`
- `tests/deployExecutionReviewWindow.test.mjs`
- `tests/deployBundleArtifactIdentity.test.mjs`
- `tests/deployRecoveryCheckpoints.test.mjs`
- `tests/deployReceiptIdempotency.test.mjs`
- `tests/projectRuntimeConfig.test.mjs`
- `specs/changes/2026-12-30-producer-deployment-review-hardening.md`

## Files Changed

- `api/lib/deployArchiveStream.ts`
  - Allows only the scrubbed root `wrangler.jsonc` as a Wrangler artifact.
  - Rejects local `.wrangler`, `.astro`, `.specy/cli`, and `.specy/legacy` state.
  - Separates multi-module Workers from static assets and emits ES-module MIME types.
- `api/lib/deployCompilation.ts` and `api/routes/projects.ts`
  - Builds a deterministic `.specy/generated/runtime-config.json` from authorized Core project/schema records.
  - Includes that artifact and its public API origin in Receipt v3 and its artifact hashes.
  - Accepts only stable schema keys requested by the CLI; Core resolves the environment-specific API slugs.
- `api/lib/projectRuntimeConfig.ts`
  - Authorizes project read access and maps only global or project-assigned, registered schemas.
  - Rejects missing, pending, ambiguous, credentialed, or insecure runtime configuration.
- `api/lib/deployExecutionEngine.ts` and `api/lib/deployExecutionStore.ts`
  - Uses Cloudflare-safe Workflow instance IDs.
  - Recovers no-ID executions from `reconciliation_required` under policy.
  - Deduplicates identical checkpoint retries while preserving conflicting evidence with a fresh attempt.
  - Returns byte-identical compilation receipts idempotently and rejects ownership/content conflicts.
- `api/routes/deployExecutions.ts`
  - Kicks the durable outbox immediately after a deploying commit while retaining cron recovery.
- `api/lib/systemConfig.ts`
  - Uses explicit TypeScript extensions required by the native Node test runner.
- `scripts/lib/migration-order.mjs`
  - Registers migrations 005–009 before the catalogue repair tail.
- Related tests covering archives, deployment state, receipt idempotency, and runtime configuration.

## Database impact

- **005:** `create_deploy_execution` reads `requestValidUntil` and populates the NOT NULL review-window column correctly.
- **006:** immutable bundle identity is `(target_id, bundle_hash, source_hash, receipt_hash)`, allowing source-only review fixes and new receipts.
- **007:** generation-fenced checkpoints and confirmation can recover `reconciliation_required`; recovery evidence resumes `deploying`.
- **008:** identical checkpoint retries are no-ops; conflicting evidence receives a new step attempt instead of being silently discarded.
- **009:** deterministic compilation retries return the original receipt only after exact ownership/content comparison, serialized by an advisory lock per receipt hash.

All five migrations were applied and replayed successfully on the connected **development** Supabase. They were applied through the direct workspace migration runner before being committed, so their `public.deployment_state` rows record `commit = workspace`. The current files match the recorded checksums, and a subsequent dry run reported no pending or drifted migrations. Committing identical files does not reapply them or rewrite that historical provenance. Migration 004 has its own aggregate-scope change record. No production migration was applied.

## Runtime and API impact

- Review archives exclude local credentials/cache state and legacy environment mappings.
- Astro server chunks deploy as Worker modules; client files remain static assets.
- Approved executions normally publish immediately; scheduled recovery remains available.
- Recovery preserves generation, target-baseline, hash, and active-readback evidence requirements.
- Runtime configuration is Specy-generated and receipt-hashed. It contains public API/auth settings and explicitly authorized schema mappings only—no media signatures, tokens, passwords, private keys, or Cloudflare `plain_text` bindings.
- The same receipt API origin is used during compile and runtime binding revision resolution.
- No new public arbitrary-configuration or arbitrary-SQL endpoint was added.

## Verification

- Core: **1023/1023**, before and after the production build.
- Root UI: **49/49**.
- PluraDash: **137/137**.
- CLI: **91/91**.
- Field Notes: **14/14**, with Astro check reporting zero errors.
- Frontend typecheck and full production build passed.
- API typecheck retains 64 known unrelated diagnostics; no touched-file diagnostic was reported.
- ESLint: zero errors, 11 pre-existing warnings.
- Real compile generated the runtime artifact and corrected D1 API origin through `specy compile`.
- Exact-artifact review verified matching source/bundle/receipt hashes, 43 Worker modules, 15 assets, complete imports, both required compatibility flags, and no local state or credentials.
- Latest deployment and promotion executions completed with active-readback confirmation.
- Live blog/event pages and community read APIs return 200; OAuth login returns an Authorization Code + PKCE redirect using S256.
- D1 contains the expected migration ledger and all six fieldnotes-owned tables with the manifest checksum.

## Remaining verification and decisions

- Supabase currently issues **ES256** tokens, while the existing Edge Runtime contract accepts **RS256 only**. Authenticated writes remain blocked until the owner chooses an RSA signing-key rotation or an explicitly versioned runtime-contract change. Verification was not weakened.
- The complete browser OAuth callback/cookie flow and owner-scoped guestbook/comment/registration writes still need to be exercised after that decision.
- Canonical public npm restoration for `@specy/edge-runtime@0.3.0` remains open; the development lockfile uses a temporary loopback mirror. The clean install also reports 22 dependency vulnerabilities that have not been remediated.
- Production release, restricted multi-user rollout, and the remaining real R2/GitHub operational gates are separate from this development proof.

## Agent documentation

- Architecture and artifact contract: [`specs/agents/producer-runtime-configuration.md`](../agents/producer-runtime-configuration.md)
- Run report, issues, verification, and blockers: [`specs/agents/fieldnotes-producer-pilot.md`](../agents/fieldnotes-producer-pilot.md)
- Updated guides: [`specs/agents/producer-cli.md`](../agents/producer-cli.md), [`specs/agents/edge-runtime.md`](../agents/edge-runtime.md), and [`specs/platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md)

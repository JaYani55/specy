# 2026-12-29 — Deploy-target implementation started with Standard Workers adapter spike

## Summary

Started the deploy-target plan with the recommended **current JSON/beta
Workers API** adapter. The first implementation slice is deliberately limited
to a Phase-0, unwired PluraDash adapter and its contract tests; it does not
enable a managed target or make a live Cloudflare mutation.

Implemented in the separate PluraDash repository:

- Worker get/create with create-race handling.
- Static-asset upload sessions and deduplicated bucket uploads.
- JSON/beta version create/get with modules, bindings, assets, compatibility
  settings, and annotations.
- Deployment create/get/list and latest-active verification.
- High-level orchestration with ordered Worker → version → deployment evidence
  hooks, no automatic mutation retries, runtime-policy hashing, and safe error /
  evidence projections.

Direct OpenAPI checks confirmed the selected endpoints and also corrected two
earlier assumptions: JSON/beta version annotations and deployment
`workers/message` are supported, and deployment get-by-ID exists. Latest-active
proof still requires the deployment list.

## Files Added

- `specs/changes/2026-12-29-deploy-target-standard-workers-adapter-spike.md`
  (this Core record)

### Separate PluraDash repository

- `plugins/pluradash/api/deploy/standardWorkersShared.ts`
- `plugins/pluradash/api/deploy/standardWorkersApiAdapter.ts`
- `plugins/pluradash/tests/standardWorkersApiAdapter.test.ts`
- `plugins/pluradash/specs/standard-workers-direct-deploy.md`
- `plugins/pluradash/specs/changes/2026-12-29-standard-workers-api-adapter-spike.md`

## Files Changed

- `specs/plans/deploy-target-bindings-implementation.md` — selects the JSON/beta
  adapter, records direct schema confirmations, and adds the §13 implementation
  log with completed and gated work.
- `specs/plans/README.md` — marks implementation started for the Phase-0 spike.
- `plugins/pluradash/specs/project-resource-bindings.md` — links the adapter
  contract from the existing plugin provider documentation.

## Impact Analysis

- **Database:** no migration or schema change. Core snapshots, execution ledger,
  outbox, RPCs, and `last_confirmed_deployed_at` remain unimplemented.
- **Core runtime/API:** no Core code, route, queue, hook registry, or generated
  file changed. The adapter is plugin-local and unwired.
- **Plugin runtime/API:** adds a caller-token-injected library adapter only. No
  managed route, provider registration, manifest intent, or live deployer was
  added.
- **Secrets/topology:** no Workers token intent, signed grant, plugin-scoped DB
  role, or separate deployer was introduced. D10 remains an explicit gate rather
  than being bypassed.
- **Compatibility:** existing GitHub sync/deploy and D1/R2 providers are
  untouched. The multipart fallback is not implemented.
- **Frontend:** no UI or bundle-source change.

## Verification

- New adapter tests: **25/25 passed**.
- Complete PluraDash suite: **83/83 passed** in 13 files.
- Strict TypeScript checks for adapter and tests passed; ESLint passed for all
  added files.
- Core frontend typecheck passed; **955/955 tests passed** before and after the
  production build; production build passed; Core UI **32/32 passed**;
  edge-runtime typecheck passed.
- Full lint: **0 errors**, 11 pre-existing warnings. `typecheck:api` retains the
  same **72 pre-existing diagnostics**, none in added files.
- `npm run dev:api` started successfully; an unauthenticated project probe
  returned the expected **401 Authentication required**.
- Direct OpenAPI pages for Worker get/create, version create/get, and deployment
  create/get/list returned HTTP 200 and were used as the adapter contract.

## Open Gates

D10 topology and plugin-scoped resource access, Core snapshots/ledger/RPCs and
durable dispatch, build container and npm mirror, provider contract v2 and
Receipt v3, target registration, Workers token intent, signed grants, beta-API
production stability, and every live Cloudflare/staging/production check remain
open. The next implementation gate is D10 followed by Phase 1 Core persistence
and dispatch work.

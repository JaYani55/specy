# 2026-12-26 — Project Resource Bindings implementation (B1–B4)

## Summary

Implemented the revised Project Resource Bindings plan across Core and the
separate PluraDash workspace:

- provider-agnostic binding/deploy-target schema, partial uniqueness, RLS and
  atomic generation-fenced RPCs;
- build-time `bindings.providers` and `bindings.deployTargets` registries;
- verified insert-only creation, explicit verification and terminal detach;
- super-admin overview API and German lazy UI;
- PluraDash D1 provider, explicit project linking and transactional lifecycle;
- opt-in deterministic compiler, trusted baselines, package patches and
  exact-SHA production receipts;
- new `@specy/edge-runtime` workspace with JWT, tenant/grant and read-path
  enforcement.

Routine incremental publishes do not demote bindings or create audit pairs.
Detached rows are immutable, live collisions return 409, and failed initial
verification inserts nothing. Legacy repositories retain their existing flow.

## Files Added (Core)

- `migrations/202612260001_project_resource_bindings.sql`
- `api/lib/bindingTypes.ts`
- `api/lib/bindingHooks.ts`
- `api/lib/bindingProviderValidation.ts`
- `api/lib/deployTargetHooks.ts`
- `api/lib/bindingValidation.ts`
- `api/lib/bindingService.ts`
- `api/lib/bindingCompiler.ts`
- `api/routes/adminBindings.ts`
- `src/pages/VerwaltungBindings.tsx`
- `src/services/adminBindingsService.ts`
- `packages/edge-runtime/{package.json,tsconfig.json,index.ts,README.md}`
- `specs/platform/project-resource-bindings.md`
- `specs/agents/edge-runtime.md`
- `specs/plans/project-resource-bindings.md`
- `specs/changes/2026-12-26-project-resource-bindings-plan.md`
- `specs/changes/2026-12-26-project-resource-bindings-implementation.md`
- `tests/projectBindings.test.mjs`
- `tests/projectBindingsMigration.test.mjs`
- `tests/pluradashBindingCompile.test.mjs`
- `tests/pluradashCfD1Provider.test.mjs`
- `tests/edgeRuntime.test.mjs`
- `tests/ui/verwaltungBindings.test.tsx`

## Files Changed (Core)

- `api/index.ts` — mounted `/api/admin/bindings`.
- `scripts/lib/migration-order.mjs` — registered the Core migration above the
  repair tail.
- `src/App.tsx`, `src/pages/Verwaltung.tsx` — lazy route and super-admin card.
- `package.json`, `package-lock.json` — workspace and `@specy/edge-runtime`.
- `tsconfig.node.json` — included `packages/**/*.ts`.
- `tests/frontendBundleBudget.test.mjs` — measured +15,904-byte adjustment for
  the new lazy overview and Edge-DB changes; eager/largest-lazy budgets hold.
- `specs/agents/plugin-hooks.md` — registered both new wired targets.
- `specs/agents/README.md`, `specs/platform/README.md`,
  `specs/platform/binding-management.md`, `specs/plans/README.md` — indexed the
  as-built contracts and BIPS distinction.
- `specs/plans/project-resource-bindings.md` — marked B1–B4 implemented (dev).

## Files Added/Changed (PluraDash, separate repository)

Added `api/bindings/{cfD1Provider,githubAppDeployTarget,githubBindingAdmin}.ts`,
`api/edgeDbBindingLifecycle.ts`, `api/sync/{bindingCompile,bindingCompileUtils}.ts`,
`migrations/040_project_bindings.sql` + downmigration, and plugin specs/change
record. Changed `api/cloudflareD1Service.ts`, `api/edgeDbService.ts`,
`api/edgeSyncConsumer.ts`, `api/edgeDb.ts`, `api/storageHooks.ts`,
`api/index.ts`, `api/sync/{engine,github,types}.ts`,
`src/pages/EdgeDbPage.tsx`, `plugin.json`, and `README.md`. Full plugin file
list and impact: `plugins/pluradash/specs/changes/2026-12-26-project-resource-bindings.md`.

## Impact Analysis

- **Database:** new Core migration with four RLS-locked tables, partial
  active-handle/exclusive-resource/default-target indexes and service-role-only
  RPCs. Plugin migration 040 adds evidence generations and transactional
  lifecycle RPCs plus a guarded downmigration. No live migration was run in this
  environment.
- **Runtime:** new admin API/UI, provider registries, D1 lifecycle and opt-in
  compiler. Routine publishes do not demote or flood audit; lifecycle work can
  block compilation intentionally. Native D1 clients need no platform token.
- **API surface:** `/api/admin/bindings/*`, `POST /edge-db/bind`, and
  `/admin/github/bindings/{opt-in,backfill}`. Two build-time hook targets added
  and documented.
- **Deploy:** ready target + valid manifest is required for opt-in. Compiler
  outputs are deterministic and receipt-verified before production merge.
  Legacy repositories keep existing behavior.
- **Deployment state:** no new component taxonomy and no tenant rows in
  `deployment_state`; BIPS is unchanged.
- **EUPL:** vendor implementation remains in the separate PluraDash repository;
  Core binding modules contain no vendor calls or `pluradash.*` references.

## Verification

- `npm run typecheck` — passed.
- `npm run typecheck:edge-runtime` — passed.
- `npm run typecheck:api` — no errors in the new Core/package/PluraDash files;
  existing plugin-workspace errors remain unrelated.
- `npm test` — **918/918 passed**, including post-build bundle checks.
- `npm run test:ui` — **19/19 passed**.
- `npm run build` — passed, including generated registries and hook lint.
- Local smoke: Vite returned HTTP 200 for `/admin/bindings` (port 8080);
  Wrangler started and returned the expected HTTP 401 for an unauthenticated
  `GET /api/admin/bindings/overview`.
- Focused suites: **45/45 passed** across compiler, migration wiring, sync
  helpers, D1 provider HTTP boundaries and signed runtime behavior.

**Not verified:** live Postgres migration/RPC behavior, real Cloudflare D1,
Octokit/GitHub and a deployed customer Worker. No Supabase PAT or external
deployment was available. Staging rollout must apply Core + plugin migrations,
run backfill, explicitly opt in one repository, then test dev push and
production deploy. External customer builds also require
`@specy/edge-runtime@0.1.0` to be published or supplied through an approved
package mirror; the local workspace link is not sufficient.

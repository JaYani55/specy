# Flows — Foundation (P0+P1): `@specy/flows` package + Core flow compiler + deploy pipeline wiring

**Date:** 2026-07-19
**Phase:** P0 spike ✅ + P1 foundation ✅ + P1 deploy wiring ✅; P2–P6 remain
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md)

---

## Summary

Implements the foundation of the Flows feature (code-defined customer workflows compiled to Cloudflare Workflows):

1. **P0 spike** — live Cloudflare validation (10/10 tests passed, see [`2026-07-19-flows-p0-spike-results.md`](./2026-07-19-flows-p0-spike-results.md))
2. **`@specy/flows` package** — runtime primitives with full validation
3. **Core flow compiler** — validation, digest computation, topology generation, workflow module codegen
4. **Deploy pipeline wiring** — `compileFlows` integrated into `compileManagedDeployment` and the `/projects/:id/deploy` route

All design decisions D1–D5 from the plan are enforced in code and covered by 86 new tests.

## Files Added

| File | Purpose |
|---|---|
| `packages/flows/package.json` | `@specy/flows@0.1.0` workspace package manifest |
| `packages/flows/tsconfig.json` | Strict TS config (mirrors edge-runtime) |
| `packages/flows/index.ts` | Runtime primitives: `defineFlow`, `step`, `confirm`, `specy` namespace, validation helpers, instance ID builders, error types |
| `packages/flows/README.md` | Package documentation |
| `api/lib/flowCompiler.ts` | Core flow compiler: input validation, digest computation (D2), topology generation, workflow module codegen, cycle detection (D3) |
| `tests/flowsPackage.test.mjs` | 48 tests for the `@specy/flows` package |
| `tests/flowCompiler.test.mjs` | 29 tests for the Core flow compiler |
| `tests/flowDeployIntegration.test.mjs` | 9 integration tests for deploy pipeline wiring |
| `specy/flows/order-fulfillment.ts` (fieldnotes-dev) | Sample flow definition for the Field Notes demo project |
| `specy/flows.ts` (fieldnotes-dev) | Flow barrel for CLI discovery |

## Files Changed

| File | Change |
|---|---|
| `package.json` | Added `typecheck:flows` script |
| `api/lib/deployCompilation.ts` | Wired `compileFlows` into `compileManagedDeployment`; flow artifacts merged into generated files, package.json, manifest, and Receipt v3 |
| `api/routes/projects.ts` | Deploy route accepts and validates `flows` input, passes to `compileManagedDeployment` |
| `specs/plans/flows-customer-workflows.md` | Updated with implementation progress |
| `specs/plans/README.md` | Updated plan entry |

## Design decisions enforced in code

- **D1** — Event-type charset validation (`EVENT_TYPE_CHARSET`: letters/digits/`-`/`_` only; `.` and `:` rejected). Single shared `FLOW_DECISION_EVENT_TYPE = 'specy-flow-decision'`.
- **D2** — Definition-digest-pinned instance IDs (`buildFlowInstanceId`: `<flowId>--<digest8>--<runId>`). Compiler computes per-flow and combined digests; generated workflow module verifies digest match at runtime (`stale_definition` error).
- **D3** — Compile-time trigger cycle detection (`detectTriggerCycles`) + deterministic child instance IDs (`buildChildInstanceId`). Self-triggers and unknown targets rejected.
- **Deterministic step IDs** — `STEP_ID_PATTERN` enforced; template literals, uppercase, underscores rejected.
- **Confirmation timeouts** — `parseWorkflowDuration` with 7-day cap; `onTimeout: 'fail' | 'deny'` validated.

## Impact analysis

- **Database:** none (PluraDash schema migrations for `flow_confirmations` / `flow_definitions` are P3).
- **Runtime:** new `@specy/flows` workspace package (zero runtime dependencies). Core gains `api/lib/flowCompiler.ts` (not yet wired into the compile route — that is P1 completion work).
- **API surface:** none yet (compile route integration, CLI commands, and PluraDash confirmation routes are remaining P1–P3 work).
- **EUPL boundary:** all code is Core-owned (EUPL). No plugin files touched. The fieldnotes-dev sample flow is producer-repo content, not core.

## Verification

- `npm run typecheck` — clean
- `npm run typecheck:flows` — clean
- `npm run typecheck:api` — no new errors (pre-existing plugin workspace errors unchanged)
- `npm test` — **1116/1116 pass** (86 new + 1030 existing, zero regressions)
- **P0 spike** — 10/10 live CF tests passed (see separate change record)

## Remaining work (P1 CLI, P2–P6)

- **P1 CLI:** `specy flows list/validate` commands; flow discovery from `specy/flows.ts` barrel; manifest wiring in CLI compile
- **P2:** PluraDash provider: `workflows` binding injection, profile v2 bump, readback coverage
- **P3:** PluraDash: `flow_confirmations` migration + downmigration, confirmation API routes, CF REST event send (handle `instance.in_finite_state` + `workflow.invalid_event_type`)
- **P4:** PluraDash: 'Workflows' sidebar item + confirmation page (German UI)
- **P5:** PluraDash: horizontal flows topology page with live status relay
- **P6:** Hardening: quotas, concurrency caps, cross-flow triggering UI, state records

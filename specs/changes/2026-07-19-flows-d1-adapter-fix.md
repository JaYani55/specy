# Flows — D1 Adapter Wiring Fix + CLI Agent Documentation

**Date:** 2026-07-19
**Phase:** D1 adapter wiring fix + CLI reproducibility documentation
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md)
**Previous:** [`2026-07-19-flows-p2-p5-implementation.md`](./2026-07-19-flows-p2-p5-implementation.md)

---

## Summary

Fixes the D1 access placeholder in the generated flow workflow module. The `@specy/edge-runtime` package was always fully implemented — the gap was in the flow compiler's code generator, which emitted a `throw` placeholder instead of wiring up the edge-runtime D1 binding.

Also adds comprehensive CLI documentation (`specy flows help`) making the flow authoring experience reproducible by an agent without Specy dashboard access.

## The Problem

The generated `SpecyFlowWorkflow` class had a placeholder for D1-accessing steps:

```typescript
// BEFORE (placeholder):
case 'specy.objects.read':
  return step.do(stepName, async () => {
    throw new SpecyFlowError(
      'D1-Zugriff wird zur Laufzeit über den generierten Edge-Runtime-Adapter aufgelöst.',
      'runtime_adapter_required',
      500,
    );
  });
```

## The Fix

The code generator now emits proper edge-runtime integration:

```typescript
// AFTER (real implementation):
case 'specy.objects.read':
  return step.do(stepName, async () => {
    const config = stepDef.config;
    const objectType = this.resolveTemplate(config.objectType as string, params);
    const objectId = this.resolveTemplate(config.objectId as string, params);
    const binding = this.getD1Binding();       // lazy edge-runtime binding
    const identity = await this.getIdentity(params); // JWT verification
    return binding.getObject(identity, objectType, objectId);
  });
```

### How It Works

1. **Compile time:** `compileFlows` receives `runtimeConfig` (issuer, JWKS URL, API origin) from `deployCompilation.ts`, which gets it from `buildProjectRuntimeConfig`. This config is embedded in the compiled registry.

2. **Generated code:** The workflow module imports `createSpecyD1Binding` and `SpecyAuthenticator` from `@specy/edge-runtime`. Two helper methods are generated:
   - `getD1Binding()` — lazily creates a `SpecyD1Binding` from `env.APP_DB` using the embedded tenant/project pins
   - `getIdentity(params)` — verifies the ES256 JWT from `params.__customerToken` via `SpecyAuthenticator`, caches the identity

3. **Runtime:** When a D1 step executes, it calls `getD1Binding()` and `getIdentity()`, then invokes the appropriate binding method. The binding checks tenant/project pins on every call.

4. **Build time:** esbuild bundles `@specy/edge-runtime` inline into the output module (747 lines vs 291 before the fix).

### Identity Model

- The caller's ES256 JWT is passed as `__customerToken` in instance params
- Verified once at workflow start via `SpecyAuthenticator.authenticate()`
- The extracted identity is cached and used for all D1 calls
- Tenant/project pins are checked by the binding on every call
- JWT expiry is checked once at verification (documented trade-off for long-running workflows)

### Graceful Degradation

When `runtimeConfig` is absent (e.g., HTTP-only flows compiled without Specy API access), D1 steps fail with a clear `runtime_config_missing` error instead of the old `runtime_adapter_required` placeholder. HTTP-only flows work without runtime config.

## Files Changed

| File | Change |
|---|---|
| `api/lib/flowCompiler.ts` | Added `FlowRuntimeConfig` type, `runtimeConfig` to `FlowCompilerInput`, embedded config in registry, rewrote `generateWorkflowModule` with edge-runtime imports, `getD1Binding()`/`getIdentity()` helpers, real D1 step implementations for all 7 D1 step kinds |
| `api/lib/deployCompilation.ts` | Pass `runtimeConfig` (from `buildProjectRuntimeConfig`) to `compileFlows` |
| `packages/flows/index.ts` | Added `runtimeConfig` to `CompiledFlowRegistry`, added `FlowIdentity` type |
| `plugins/specy-cli/src/flows.ts` | Added `FLOWS_HELP` constant with comprehensive authoring guide, `flowsHelp()` function |
| `plugins/specy-cli/src/cli.ts` | Wired `flows help` command, updated HELP text |
| `tests/flowCompilerD1.test.mjs` | 10 new tests for D1-enabled code generation |

## CLI Documentation (`specy flows help`)

The help system provides a complete agent-reproducible guide:
- Quick start: create → validate → compile → build → deploy
- All 10 step types with config schemas
- Template syntax (`${params.path}`)
- Authentication model for D1 steps
- Validation rules
- Trigger examples with `wrangler workflows trigger`

An agent can create, validate, and understand flows using only:
```
npx specy flows help       # read the guide
npx specy flows validate   # check locally (no Specy access)
npx specy flows list       # see discovered flows
```

## Verification

| Gate | Result |
|---|---|
| Core `npm run typecheck` | ✅ clean |
| Core `npm run typecheck:api` | ✅ no new errors |
| Core `npm test` | ✅ 1126/1126 (+10 new D1 tests) |
| CLI `npm run typecheck` | ✅ clean |
| CLI `npm test` | ✅ 99/99 |
| PluraDash `vitest` | ✅ 183/183 |
| Generated module | ✅ 747 lines, edge-runtime bundled inline |
| `specy flows help` | ✅ full guide displayed |

## Remaining Work

- **Deploy updated Core worker** with PluraDash plugin changes (flows API routes)
- **Full confirm round-trip** via dashboard UI (blocked on deployment)
- **P6 hardening:** quotas, reaper jobs, cross-flow UI
- **Flow definition registration** post-deploy

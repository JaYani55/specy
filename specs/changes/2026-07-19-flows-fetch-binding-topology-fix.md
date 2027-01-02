# Flows — Fetch `this` Binding Fix + Topology Data Population

**Date:** 2026-07-19
**Phase:** Bug fixes — "Illegal invocation" error + empty topology data
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-cf-client-topology-fix.md`](./2026-07-19-flows-cf-client-topology-fix.md)

---

## Summary

Fixes two bugs reported after redeployment:

1. **"Illegal invocation" error** — `fetch` in Cloudflare Workers must be called with the global `this` binding. Storing `fetch` as a property and calling it as `this.fetchFn(...)` loses the context. Fixed with `globalThis.fetch.bind(globalThis)` in three places.

2. **Empty topology data** — Old flow definitions in the database had `topology_json: { nodes: [], edges: [] }` from before the topology embedding fix. The GET endpoint now filters to `status: 'active'` by default, and the self-registration marks old digests as `stale`.

## Bug 1: "Illegal invocation" — fetch `this` binding

### Root cause

Cloudflare Workers' `fetch` is not a standalone function — it requires the global `this` context. This pattern fails:

```typescript
// WRONG: loses `this` binding
this.fetchFn = fetch;
await this.fetchFn(url, ...);  // "Illegal invocation" error
```

### The fix

```typescript
// CORRECT: bind to globalThis
this.fetchFn = globalThis.fetch.bind(globalThis);
```

### Files fixed

| File | Change |
|---|---|
| `plugins/pluradash/api/flows/cfWorkflowsClient.ts` | `this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)` |
| `api/lib/flowCompiler.ts` | Generated code: `const fetchFn = this.env.fetchFn ?? globalThis.fetch.bind(globalThis)` |
| `packages/flows/index.ts` | `const fetchFn = ctx.fetchFn ?? globalThis.fetch.bind(globalThis)` |

### Additional fix: template literal parser error

While fixing the codegen, a `(...args) => globalThis.fetch(...args)` arrow function inside the template literal caused a TypeScript parser error (`TS1005: ';' expected`). The spread syntax `...args` inside the template literal confused the parser. Replaced with `.bind(globalThis)` which is simpler and avoids the issue.

## Bug 2: Empty topology data

### Root cause

Old flow definitions were registered before the topology embedding fix, with `topology_json: { nodes: [], edges: [] }`. The GET endpoint returned all definitions (including stale ones), so the UI showed the old empty-topology definition.

### The fix

1. **GET /definitions** now filters to `status: 'active'` by default. Stale definitions are hidden unless `?include_stale=true` is passed.

2. **Self-registration** now marks previous digests as `stale` before upserting the new definition (D2 version skew), matching the deploy hook behavior.

## Verification

| Gate | Result |
|---|---|
| Core typecheck | ✅ clean |
| Core tests | ✅ 1126/1126 |
| PluraDash tests | ✅ 183/183 |
| E2E flow | ✅ Trigger → prepare → register → wait → REST decision → finalize → Completed |
| Generated code | ✅ Contains `fetch.bind(globalThis)` |

## Remaining Work

- **Dashboard UI test** — verify the Flows page shows topology and confirm/deny buttons work (requires browser)
- **D1 adapter E2E** — verify D1 access with real ES256 JWT
- **Production API token** — replace OAuth token with scoped API token
- **P6 hardening** — quotas, reaper jobs, cross-flow UI

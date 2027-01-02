# Flows — Root Cause Fixes: Secrets Store, Fetch Binding, Topology Update

**Date:** 2026-07-19
**Phase:** Critical bug fixes — UI not working despite backend E2E passing
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-fetch-binding-topology-fix.md`](./2026-07-19-flows-fetch-binding-topology-fix.md)

---

## Summary

The backend E2E tests passed (trigger → confirm → complete via REST API), but the UI showed no changes. Investigation revealed **three independent root causes** that only manifest in the Cloudflare Workers runtime, not in local tests:

## Root Cause 1: Secrets Store bindings are objects, not strings

**Symptom:** "Illegal invocation" / auth failures on all CF API calls from the Core worker.

**Cause:** `createCfWorkflowsClient` did:
```typescript
// WRONG: Secrets Store binding is an object, not a string
const apiToken = String(env.SS_PLURADASH_WORKERS_TOKEN ?? '');
// Result: "[object Object]" used as Bearer token → all API calls fail auth
```

Secrets Store bindings expose an async `.get()` method:
```typescript
// CORRECT:
const apiToken = await env.SS_PLURADASH_WORKERS_TOKEN.get();
```

**Fix:** `createCfWorkflowsClient` is now `async` and calls `.get()` on the binding. All 4 callers updated with `await`. Falls back to plain text env var for local dev.

**Files:** `plugins/pluradash/api/flows/cfWorkflowsClient.ts`, `plugins/pluradash/api/routes/flows.ts`

## Root Cause 2: `fetch` loses `this` binding in Workers

**Symptom:** "Illegal invocation: function called with incorrect `this` reference"

**Cause:** Storing `fetch` as a property and calling it as `this.fetchFn(...)` loses the global `this` context that Cloudflare Workers requires.

**Fix:** Use `globalThis.fetch.bind(globalThis)` in all three locations:
- `cfWorkflowsClient.ts` (constructor)
- `flowCompiler.ts` codegen (generated HTTP step code)
- `packages/flows/index.ts` (runtime primitives)

**Note:** An arrow function `(...args) => globalThis.fetch(...args)` inside the codegen template literal caused a TypeScript parser error (`TS1005`). `.bind()` avoids this.

## Root Cause 3: Topology only updated on first registration

**Symptom:** Flow definitions in the database had empty topology (`{ nodes: [], edges: [] }`) even after the topology embedding fix.

**Cause:** The self-registration fallback in `POST /confirmations` only ran when NO flow definition existed:
```typescript
if (flowDef) {
  // Use existing definition — topology NEVER updated
  resolvedTenantId = flowDef.tenant_id;
} else {
  // Only here was topology stored
  await upsert({ topology_json: flowTopology, ... });
}
```

Old definitions (created before the topology fix) were found on every subsequent registration, so topology was never updated.

**Fix:** Topology is now **always** updated when the request includes it, regardless of whether a definition already exists. Old digests are marked `stale`. GET `/definitions` filters to `status: 'active'` by default.

**Files:** `plugins/pluradash/api/routes/flows.ts`

## Verification

| Gate | Result |
|---|---|
| Core tests | ✅ 1126/1126 |
| PluraDash tests | ✅ 185/185 (added Secrets Store binding tests) |
| E2E flow via REST API | ✅ Completed |
| TypeScript | ✅ Clean (my files) |

## What the user should check

1. **Hard refresh the browser** (Ctrl+Shift+R) — the SPA may be cached
2. **Trigger a new flow** — this updates the topology in the database
3. **Check browser DevTools Network tab** — look for API errors on the Flows page
4. **The confirm button** should now work — the Secrets Store `.get()` fix means the Core worker can read the CF token

## Remaining Work

- **Dashboard UI verification** — needs a browser to confirm the fixes work end-to-end
- **D1 adapter E2E** — verify D1 access with real ES256 JWT
- **Production API token** — replace OAuth token with scoped API token
- **P6 hardening** — quotas, reaper jobs

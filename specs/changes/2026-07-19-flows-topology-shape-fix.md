# Flows — Topology Shape Mismatch Fix

**Date:** 2026-07-19
**Phase:** Bug fix — topology data present in DB but not rendered
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-params-object-fix.md`](./2026-07-19-flows-params-object-fix.md)

---

## Summary

The user confirmed flows + confirmations work, but the topology remained empty. Diagnosis via direct Supabase query (Management API + PAT) showed the data was **correct in the database** — the bug was a **shape mismatch in the UI component**.

## Diagnosis

Direct DB query (Supabase Management API):
```sql
SELECT flow_id, tenant_id, status, jsonb_array_length(topology_json->'nodes')
FROM pluradash.flow_definitions WHERE status='active';
-- → order-fulfillment | f7f9123f-... | active | 6 nodes
```

The topology was stored correctly (6 nodes, correct tenant, active status). The API's filters (`tenant_id`, `status='active'`) match. So the API returns the data — but the UI renders nothing.

## Root Cause: Shape Mismatch

`FlowTopologyView` expected the **full-file shape** from `flows-topology.json`:

```typescript
// Expected: { version: 1, flows: { [flowId]: { nodes, edges } } }
const flowData = data?.flows?.[flowId];  // always undefined!
```

But `flow_definitions.topology_json` stores the **per-flow shape**:

```typescript
// Actual: { nodes: [...], edges: [...] }
```

`data?.flows?.[flowId]` was always `undefined` → the component returned empty nodes → "Keine Topologie-Daten" rendering.

## The Fix

Handle both shapes in `FlowTopologyView`:

```typescript
const direct = data as unknown as { nodes?: TopologyNode[]; edges?: TopologyEdge[] };
const flowData = (direct?.nodes && Array.isArray(direct.nodes))
  ? { nodes: direct.nodes, edges: direct.edges ?? [] }
  : data?.flows?.[flowId];
if (!flowData || !Array.isArray(flowData.nodes)) return { nodes: [], edges: [] };
```

## Verification

| Gate | Result |
|---|---|
| Typecheck | ✅ clean |
| PluraDash tests | ✅ 185/185 |
| SPA rebuilt (`npm run build`) | ✅ FlowTopologyView chunk contains `Array.isArray` fix |
| Core worker redeployed (with SPA assets) | ✅ Version `d5a145c1` |
| DB state | ✅ active definition, 6 nodes, correct tenant |

## User Action

**Hard refresh the browser** (Ctrl+Shift+R). The new SPA chunk (`FlowTopologyView-D3nJdZi5.js`) has a new hash so cache-busting should be automatic, but the index.html may be cached.

## Remaining Work

- **D1 adapter E2E** — D1 steps with real ES256 JWT
- **Confirmation expiry reaper** — stale pending confirmations
- **P6 hardening** — quotas, cross-flow UI

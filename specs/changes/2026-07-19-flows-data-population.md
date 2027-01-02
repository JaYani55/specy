# Flows — Data Population: Deploy Hook, Instance Tracking, Trigger UI

**Date:** 2026-07-19
**Phase:** P2/P5 completion — data population for Flows UI
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13.2
**Previous:** [`2026-07-19-flows-d1-adapter-fix.md`](./2026-07-19-flows-d1-adapter-fix.md)

---

## Summary

Implements the data population layer that was blocking the Flows UI from showing any data:

1. **Deploy confirmation hook** — `registerFlowDefinitions()` in `pluraconWorkersWorkflow.ts` writes flow definitions + topology to `pluradash.flow_definitions` after Core confirmation succeeds. Marks previous definition digests as `stale` (D2 version skew tracking).

2. **Instance tracking** — `POST /flows/trigger` endpoint creates a Cloudflare Workflow instance via the CF REST API and records it in `pluradash.flow_instances`. `POST /flows/instances/sync` syncs instance statuses from CF to the local database.

3. **FlowsPage UI updates** — Added "Flow starten" (trigger) button on each flow card and "Status aktualisieren" (sync) button to refresh instance statuses from CF.

## Files Changed

| File | Change |
|---|---|
| `plugins/pluradash/api/deploy/pluraconWorkersWorkflow.ts` | Added `PreparedFlowDefinition` interface, `flowDefinitions` + `receiptHash` + `env` to `PreparedPluraconDeployment`, flow topology reading from bundle in `preparePluraconDeployment`, `registerFlowDefinitions()` method called after Core confirmation |
| `plugins/pluradash/api/routes/flows.ts` | Added `POST /trigger` endpoint (creates CF instance + records in DB), `POST /instances/sync` endpoint (syncs statuses from CF), `mapCfStatus()` helper |
| `plugins/pluradash/src/pages/FlowsPage.tsx` | Added `triggerFlow()` and `syncInstances()` functions, "Flow starten" button on flow cards, "Status aktualisieren" sync button, instance count display |
| `specs/plans/flows-customer-workflows.md` | Updated §13 checklist with completed items |

## How It Works

### Deploy Confirmation Hook
```
Deploy workflow completes
  → Core confirmation succeeds
  → registerFlowDefinitions() called
    → Reads flow definitions from prepared deployment
    → Marks old digests as 'stale' (D2)
    → Upserts new definitions into flow_definitions
    → Best-effort: errors logged, don't fail deployment
```

### Instance Tracking
```
User clicks "Flow starten" in Flows UI
  → POST /flows/trigger
    → Validates user permission
    → Loads active flow definition (gets digest)
    → Builds instance ID: <flowId>--<digest8>--<runId>
    → Creates CF Workflow instance via REST API
    → Records instance in flow_instances table
  → User clicks "Status aktualisieren"
  → POST /flows/instances/sync
    → Fetches status from CF for each non-terminal instance
    → Updates local database with current status
```

## Verification

| Gate | Result |
|---|---|
| Core `npm run typecheck` | ✅ clean |
| Core `npm test` | ✅ 1126/1126 |
| PluraDash `vitest` | ✅ 183/183 |

## Remaining Work

- **E2E verification** — Full confirm round-trip now that migration is applied and code is deployed
- **Confirmation expiry reaper** — Scheduled job or lazy check on read
- **P6 hardening** — Quotas, concurrency caps, cross-flow UI

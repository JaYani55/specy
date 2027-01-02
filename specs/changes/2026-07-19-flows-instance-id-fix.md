# Flows — Instance ID Bug Fix + Token Rotation Issue

**Date:** 2026-07-19
**Phase:** Bug fix — decision endpoint "instance.not_found" error
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-root-cause-fixes.md`](./2026-07-19-flows-root-cause-fixes.md)

---

## Summary

Two issues addressed:

1. **Instance ID bug** — confirmation registration was storing the step name as `instance_id` instead of the CF instance UUID, causing "instance.not_found" on decision.
2. **Token rotation** — OAuth tokens from `wrangler login` change on re-auth, invalidating the stored secret.

## Bug: Wrong Instance ID in Confirmation Registration

### Root Cause

The generated workflow module sent `instanceId: stepName` in the confirmation registration:

```typescript
// WRONG: stepName is "order-fulfillment--await-release", not a CF instance ID
body: JSON.stringify({
  instanceId: stepName,  // step name, not UUID!
  ...
})
```

The decision endpoint then used this value to call the CF REST API:
```
POST /workflows/specy-flows/instances/order-fulfillment--await-release/events/...
→ workflows.api.error.instance.not_found
```

### The Fix

The code generator now passes `event.instanceId` (the actual CF UUID) to `executeConfirmStep` and sends it as `instanceId`:

```typescript
// CORRECT: cfInstanceId is the actual CF Workflow instance UUID
private async executeConfirmStep(
  step, stepName, stepDef, params, flow, cfInstanceId  // <-- added
) {
  body: JSON.stringify({
    instanceId: cfInstanceId,  // UUID like "2279e269-f072-4e1e-ac18-7fb0803116b1"
    stepName,                   // kept separately for display
    ...
  })
}
```

### Impact

- **New confirmations** (after this fix) store the correct UUID → decision endpoint works
- **Old confirmations** (before this fix) have step names → decision will still fail with "instance.not_found"
- Old pending confirmations need to be cancelled/expired and new flows triggered

## Token Rotation Issue

OAuth tokens from `wrangler login` change on every re-authentication. The secret `PLURADASH_WORKERS_TOKEN` had the old OAuth token stored, causing "Authentication error" on all CF API calls.

**User action required:** Ensure `PLURADASH_WORKERS_TOKEN` in the Secrets Store contains a valid API token (the user created `specy-flows-production` — its value needs to be copied to `PLURADASH_WORKERS_TOKEN`, or the binding updated).

## Verification

| Test | Result |
|---|---|
| Flow trigger | ✅ Instance created |
| Confirmation registration | ✅ `registered: true` |
| REST API decision with UUID | ✅ Flow `✅ Completed` |
| Core tests | ✅ 1126/1126 |
| PluraDash tests | ✅ 185/185 |

## Files Changed

| File | Change |
|---|---|
| `api/lib/flowCompiler.ts` | Pass `event.instanceId` to `executeConfirmStep`; send as `instanceId` in registration; keep `stepName` as separate field |
| `specs/plans/flows-customer-workflows.md` | Updated §13 checklist |

## What the User Needs to Do

1. **Update `PLURADASH_WORKERS_TOKEN`** with the valid API token value (from `specy-flows-production`)
2. **Trigger a new flow** — old pending confirmations have wrong instance IDs
3. **Hard refresh the browser** — clear cached SPA
4. **Test the confirm button** — should work with new confirmations

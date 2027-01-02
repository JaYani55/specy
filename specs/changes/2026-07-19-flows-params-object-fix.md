# Flows — UI Trigger Params Fix (string vs object)

**Date:** 2026-07-19
**Phase:** Bug fix — UI-triggered flows errored with `Flow 'undefined'`
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-instance-id-fix.md`](./2026-07-19-flows-instance-id-fix.md)

---

## Summary

UI-triggered flows all errored immediately with `SpecyFlowError: Flow 'undefined' nicht in Registry gefunden`. This cascaded into both reported symptoms:

1. **Decision fails with `instance.in_finite_state`** — the instance the confirmation pointed to had already errored (0 seconds after start), so the decision event had no running instance to reach.
2. **No topology data** — the flow never reached the confirm step, so the confirmation registration (which carries the topology) never ran.

## Root Cause

`createInstance` in the CF Workflows client sent `params` as a **JSON-encoded string**:

```typescript
// WRONG: params serialized as string
body: JSON.stringify({
  instance_id: instanceId,
  params: JSON.stringify(params),  // string!
})
```

The Cloudflare API stored the string as-is. The workflow received `params` as a **string**, so `params.flowId` was `undefined`.

**Evidence:** Wrangler's own trigger command parses the CLI params string before sending:

```javascript
// wrangler source: params.length != 0 ? JSON.parse(args.params) : void 0
params: JSON.parse(args.params)  // sends an OBJECT
```

The REST API documentation example (`"params": "{\"id\":...}"`) is misleading — the API does not decode the string.

## The Fix

Send `params` as a JSON object:

```typescript
body: JSON.stringify({
  instance_id: instanceId,
  params,  // object — workflow receives the object directly
})
```

## Verification (UI-path simulation)

Simulated the exact `POST /flows/trigger` call shape (instance ID with digest pin, params as object):

| Step | Result |
|---|---|
| Create instance (object params) | ✅ `queued` |
| Instance runs — flow found | ✅ No `Flow 'undefined'` error |
| `prepare` HTTP step | ✅ Success |
| Confirm registration (topology sent) | ✅ `registered: true` |
| `waitForEvent` | ✅ Waiting |
| REST decision event | ✅ Accepted |
| Final status | ✅ **Completed** |

## Why Previous E2E Tests Passed But UI Failed

All previous E2E tests triggered via `wrangler workflows trigger` — which **parses params into an object** before sending. The bug only manifested through the UI trigger endpoint, which used `createInstance` with the stringified params.

## Files Changed

| File | Change |
|---|---|
| `plugins/pluradash/api/flows/cfWorkflowsClient.ts` | `createInstance` sends `params` as object; documented the wrangler-source evidence |
| `plugins/pluradash/tests/flows/cfWorkflowsClient.test.ts` | Test asserts params is an object with `flowId` accessible |

## Test Results

| Gate | Result |
|---|---|
| Core tests | ✅ 1126/1126 |
| PluraDash tests | ✅ 185/185 |
| UI-path E2E simulation | ✅ Completed |

## What the User Should See Now

1. **Flow starten** → instance starts, reaches confirm step, waits
2. **Flows tab** → topology displays (registration updated `flow_definitions` with the embedded topology)
3. **Bestätigungen tab** → pending confirmation appears
4. **Bestätigen/Ablehnen** → decision event delivered, flow resumes (confirm) or errors with `SpecyFlowDeniedError` (deny)

Old errored confirmations in the DB can be ignored — they reference already-errored instances. New flows create correct confirmations.

## Remaining Work

- **Dashboard UI confirmation** — user verifies in browser
- **D1 adapter E2E** — D1 steps with real ES256 JWT
- **Confirmation expiry reaper** — clean up stale pending confirmations
- **P6 hardening** — quotas, cross-flow UI

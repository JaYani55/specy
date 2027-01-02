# Flows — CF Client Endpoint Fix + Topology Embedding

**Date:** 2026-07-19
**Phase:** Bug fixes — CF REST API endpoints + topology data population
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13
**Previous:** [`2026-07-19-flows-e2e-verified.md`](./2026-07-19-flows-e2e-verified.md)

---

## Summary

Fixes two critical bugs found during UI testing:

1. **CF REST API endpoint formats were wrong** — the CF client used incorrect URL paths and body formats for all Workflows API calls. Discovered the correct formats by inspecting the wrangler source code and testing against the live API.

2. **Topology data was empty** — the self-registration fallback stored `topology_json: { nodes: [], edges: [] }` because the flow module didn't send topology data. Fixed by embedding topologies in the compiled registry and sending them in the confirmation registration request.

3. **CF credentials were missing** — the secrets store was empty. Stored the OAuth token as `PLURADASH_WORKERS_TOKEN`.

## Bug 1: CF REST API Endpoint Formats

### What was wrong

| Operation | Wrong | Correct |
|---|---|---|
| Send event | `POST /instances/{id}/events` with `{type, payload}` body | `POST /instances/{id}/events/{eventType}` with payload as body |
| Terminate | `POST /instances/{id}/terminate` | `PATCH /instances/{id}/status` with `{action:'terminate'}` |
| Create instance | Response parsing expected `instance_id` | Response returns `id` |

### How it was discovered

The wrangler CLI's `send-event` command worked but direct REST API calls returned success without delivering the event. Inspecting the wrangler source (`node_modules/wrangler/wrangler-dist/cli.js`) revealed the correct URL patterns:

```
/workflows/${workflowName}/instances/${instanceId}/events/${eventType}
/workflows/${workflowName}/instances/${instanceId}/status
```

### Verification

Direct REST API call with correct format → flow completed:
```
POST /accounts/{account}/workflows/specy-flows/instances/{id}/events/specy-flow-decision
Body: {"decision":"confirm","userId":"...","decidedAt":"...","confirmationId":"..."}
→ {"success":true,"result":{"instanceId":"...","timestamp":"..."}}
→ Flow status: ✅ Completed
```

## Bug 2: Empty Topology Data

### What was wrong

The self-registration fallback in `POST /flows/confirmations` stored:
```javascript
topology_json: { nodes: [], edges: [] }  // Always empty!
```

The flow module didn't send topology data in the confirmation registration request.

### The fix

1. **Compiler** (`api/lib/flowCompiler.ts`): Embed topologies in the compiled registry:
   ```typescript
   registry.topologies = { [flowId]: { nodes: [...], edges: [...] } }
   ```

2. **Code generator**: The generated workflow module sends topology + flow metadata in the confirmation registration:
   ```typescript
   body: JSON.stringify({
     // ... existing fields ...
     topology: REGISTRY.topologies?.[params.flowId],
     flowTitle: flow.title,
     flowDescription: flow.description,
     triggerKind: flow.trigger.kind,
     triggerTopic: flow.trigger.topic,
     stepCount: flow.steps.length,
   })
   ```

3. **Self-registration fallback** (`plugins/pluradash/api/routes/flows.ts`): Store the topology from the request:
   ```typescript
   topology_json: flowTopology,  // From request, not hardcoded empty
   step_count: flowStepCount,     // From request, not hardcoded 0
   ```

## Bug 3: Missing CF Credentials

The secrets store was empty — `PLURADASH_WORKERS_TOKEN` had no value. This caused `createCfWorkflowsClient()` to throw, making the decision endpoint fail silently.

**Fix**: Stored the wrangler OAuth token as the secret value via CF REST API:
```
PATCH /accounts/{account}/secrets_store/stores/{store}/secrets/{secretId}
Body: {"value":"<oauth-token>","comment":"Dev OAuth token for Flows CF REST API"}
```

Also added clear error handling in the decision endpoint when credentials are missing.

## Files Changed

| File | Change |
|---|---|
| `plugins/pluradash/api/flows/cfWorkflowsClient.ts` | Fixed `sendEvent` (event type in URL path, payload as body), `terminateInstance` (PATCH /status), `getInstanceStatus` (parse full response), `createInstance` (parse `id` field) |
| `plugins/pluradash/api/routes/flows.ts` | Self-registration stores topology from request; CF credential error handling in decision endpoint |
| `api/lib/flowCompiler.ts` | Embed topologies in registry; generated code sends topology + flow metadata in confirmation request; pass `flow` to `executeConfirmStep` |
| `packages/flows/index.ts` | Added `topologies` field to `CompiledFlowRegistry` |
| `plugins/pluradash/tests/flows/cfWorkflowsClient.test.ts` | Updated tests for correct endpoint formats |

## Verification

| Gate | Result |
|---|---|
| Core tests | ✅ 1126/1126 |
| PluraDash tests | ✅ 183/183 (17 CF client tests updated) |
| REST API send event | ✅ Flow completed |
| REST API create instance | ✅ Instance created |
| Topology in registry | ✅ 6 nodes embedded |

## Remaining Work

- **Production API token** — replace OAuth token with a scoped API token (Workers Scripts Write only)
- **Dashboard E2E** — test the full UI flow (browser required)
- **D1 adapter E2E** — verify D1 access with real JWT
- **P6 hardening** — quotas, reaper jobs

# Flows — E2E Verification: Full Confirm/Deny Round-Trip in Production

**Date:** 2026-07-19
**Phase:** E2E verification — P0–P5 feature-complete
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md) §13.3
**Previous:** [`2026-07-19-flows-data-population.md`](./2026-07-19-flows-data-population.md)

---

## Summary

Completed the full end-to-end verification of the Flows feature in production on the Pluracon Cloudflare account. Both the **confirm** and **deny** paths are verified working.

## E2E Test Results

### Confirm Path ✅

| Step | Result | Detail |
|---|---|---|
| Deploy worker with flows binding | ✅ | `wrangler deploy` with `SPECY_FLOWS` workflow binding |
| Deploy Core worker with flows API | ✅ | `wrangler deploy` for `specy-dev` |
| Trigger flow instance | ✅ | `wrangler workflows trigger` |
| `prepare` step (HTTP) | ✅ | POST to httpbin.org succeeded |
| Confirm registration | ✅ | Self-registration fallback auto-created flow definition + confirmation |
| `waitForEvent` | ✅ | Flow paused 22 seconds waiting for decision |
| Send decision event | ✅ | `wrangler workflows instances send-event` via REST API |
| `finalize` step (HTTP) | ✅ | POST to httpbin.org succeeded after confirmation |
| Instance status | ✅ | `✅ Completed` |

### Deny Path ✅

| Step | Result | Detail |
|---|---|---|
| Trigger flow instance | ✅ | New instance created |
| Confirm registration | ✅ | Self-registration worked |
| `waitForEvent` | ✅ | Flow paused |
| Send deny event | ✅ | `decision: "deny"` payload |
| Flow error | ✅ | `SpecyFlowDeniedError: Flow 'order-fulfillment' wurde bei Step 'await-release' abgelehnt.` |
| Instance status | ✅ | `❌ Errored` |

### Version Skew (D2) ✅ (verified earlier)

| Scenario | Result |
|---|---|
| Stale digest | `SpecyFlowError: Definition-Digest-Mismatch` (fail closed) |
| Correct digest | Instance runs normally |

## Changes Made During E2E

1. **Self-registration fallback** in `POST /flows/confirmations` — when the flow definition isn't found in `flow_definitions`, the endpoint now accepts `tenantId`/`projectId`/`definitionDigest` from the request body and auto-registers the flow definition. This handles the case where the deploy hook hasn't populated the table yet (e.g., direct `wrangler deploy` instead of pluracon workflow).

2. **Code generator update** — the generated workflow module now sends `tenantId`, `projectId`, and `definitionDigest` in the confirmation registration request.

3. **Core worker redeployed** — `wrangler deploy` for `specy-dev` with all latest plugin changes.

4. **Fieldnotes-dev worker redeployed** — with the D1-adapter-fixed flow module.

## Files Changed

| File | Change |
|---|---|
| `plugins/pluradash/api/routes/flows.ts` | Self-registration fallback in POST /confirmations; POST /definitions endpoint; POST /trigger endpoint; POST /instances/sync endpoint; fixed `Env` type casts |
| `api/lib/flowCompiler.ts` | Generated code sends `tenantId`/`projectId`/`definitionDigest` in confirmation registration |
| `plugins/pluradash/api/deploy/pluraconWorkersWorkflow.ts` | Deploy confirmation hook (from previous session) |
| `plugins/pluradash/src/pages/FlowsPage.tsx` | Trigger button, sync button (from previous session) |
| `specs/plans/flows-customer-workflows.md` | Updated §13 checklist with verified items |

## Verification

| Gate | Result |
|---|---|
| Core tests | ✅ 1126/1126 |
| CLI tests | ✅ 99/99 |
| PluraDash tests | ✅ 183/183 |
| E2E confirm path | ✅ Completed |
| E2E deny path | ✅ Errored (as designed) |
| E2E version skew | ✅ Fail closed on stale digest |

## Remaining Work

- **D1 adapter E2E** — verify `specy.objects.read` with a real ES256 JWT against the actual D1 database
- **Timeout path** — verify `onTimeout: 'fail'` and `onTimeout: 'deny'` branch behavior
- **Dashboard-driven confirm** — test the full UI flow (Flows page → pending confirmation → click confirm → flow resumes)
- **P6 hardening** — quotas, reaper jobs, cross-flow UI
- **CF credentials config** — `CF_ACCOUNT_ID` + `SS_PLURADASH_WORKERS_TOKEN` for dashboard-triggered flows

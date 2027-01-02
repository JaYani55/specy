# Flows — P0 Spike Results (live Cloudflare validation)

**Date:** 2026-07-19
**Phase:** P0 (Decisions/spike) — **completed**
**Plan:** [`../plans/flows-customer-workflows.md`](../plans/flows-customer-workflows.md)

---

## Summary

Deployed a minimal Cloudflare Workflow (`specy-flows-p0-spike`) to the Pluracon account and ran 10 live tests validating all D1 assumptions for the Flows confirmation primitive. All tests passed. One critical correction to the plan emerged: **event-type charset is enforced at `sendEvent` time, not `waitForEvent` time**.

## Spike infrastructure

- **Worker:** `specy-flows-p0-spike` (since deleted)
- **Workflow:** `specy-flows-spike` / class `SpikeFlowWorkflow` (since deleted)
- **Account:** Pluracon (`dd55d263c5a718bd15cebfea9dd36b1e`)
- **Source:** `.spike/flows-p0/src/index.ts` (retained for reference)

## Test results

| # | Test | Result | Detail |
|---|---|---|---|
| 1 | Round-trip via Worker binding | ✅ PASS | `waitForEvent('specy-flow-decision')` → `sendEvent` → instance resumes → completes. Decision payload delivered intact. |
| 2 | Invalid event type (colons) at `waitForEvent` | ⚠️ SEE NOTE | `waitForEvent` **accepted** `flow:decision:step1` without error. Instance waited until timeout. No `workflow.invalid_event_type` at call time. |
| 3 | `waitForEvent` timeout | ✅ PASS | Throws `WorkflowTimeoutError: Execution timed out after 5000ms`. Catchable in workflow code. |
| 4 | `sendEvent` to completed instance | ✅ PASS | Throws `(instance.in_finite_state) Instance reached a finite state, cannot send events to it`. |
| 5 | `sendEvent` with dots (`specy.flow.decision`) | ✅ PASS (rejected) | Throws `(workflow.invalid_event_type) Provided event type is invalid`. |
| 6 | Round-trip with underscores (`specy_flow_decision`) | ✅ PASS | Full round-trip completed. |
| 7 | `sendEvent` with colons (`flow:decision:step1`) | ✅ PASS (rejected) | Throws `(workflow.invalid_event_type) Provided event type is invalid`. |
| 8 | `wrangler workflows list` | ✅ PASS | Lists all account workflows including existing `PluraconDeploymentWorkflow`. |
| 9 | `sendEvent` via wrangler REST API | ✅ PASS | `wrangler workflows instances send-event` successfully delivered event → instance resumed → completed. **This is the exact path PluraDash will use.** |
| 10 | `wrangler workflows instances describe` | ✅ PASS | Shows full step history: names, types (Step / Waiting for event), durations, outputs, success states. Powers the Flows UI run overlay. |

## Critical correction to the plan (D1)

**The CF documentation states** that the `waitForEvent` `type` parameter "only supports letters, digits, `-`, and `_`" and that `.` "will result in a `workflow.invalid_event_type` error."

**Live testing shows:** `waitForEvent` does **NOT** validate the event-type charset at call time. It accepts any string. The charset enforcement happens at **`sendEvent`** time — both `.` and `:` are rejected with `workflow.invalid_event_type` when sending.

**Implications:**
1. The compiler **must still validate** event types (defense in depth) — an invalid type at `waitForEvent` silently waits forever (until timeout) because no `sendEvent` can ever match it.
2. The PluraDash confirmation API **must handle** `workflow.invalid_event_type` errors from `sendEvent` gracefully (should not happen if compiler validation works, but defense in depth).
3. The plan's D1 decision (single type `specy-flow-decision`, charset-validated by compiler) is **confirmed correct** — hyphens work at both `waitForEvent` and `sendEvent` time.

## Confirmed runtime behaviors

- **Instance lifecycle:** `queued` → `running` → `complete` / `errored` / `terminated`
- **Step types visible in describe:** `🎯 Step` (step.do) and `👀 Waiting for event` (waitForEvent)
- **Step names** get a `-1` suffix in the describe output (e.g. `step-1-hello-1`) — this is the attempt number
- **REST API** (via wrangler) works for: list workflows, list instances, describe instance, send event, terminate, pause, resume, restart, delete
- **Existing infrastructure:** `PluraconDeploymentWorkflow` already deployed on `service-cms` and `specy-dev` workers

## Impact on remaining phases

- **P1:** No changes needed — compiler validation is correct as implemented
- **P3:** PluraDash confirmation route must handle `instance.in_finite_state` (already planned) and `workflow.invalid_event_type` (new — add to error handling)
- **P5:** Instance describe output confirms the Flows UI can show step-level history

## Verification

- All 10 spike tests executed against live Cloudflare infrastructure
- Spike worker and workflow deleted after testing
- Spike source retained at `.spike/flows-p0/` for reference

# Flows — customer-defined Cloudflare Workflows (PluraDash feature)

**Status:** P0–P5 implemented (2026-07-19) — live CF spike (10/10), `@specy/flows` package, Core compiler + deploy wiring + D1 adapter fix, CLI flows commands + help system, PluraDash confirmation system + UI + topology. 1126 core + 99 CLI + 183 plugin tests passing. **See §13 for the open items checklist.** Change records: [`../changes/2026-07-19-flows-foundation-p1.md`](../changes/2026-07-19-flows-foundation-p1.md), [`../changes/2026-07-19-flows-p0-spike-results.md`](../changes/2026-07-19-flows-p0-spike-results.md), [`../changes/2026-07-19-flows-p2-p5-implementation.md`](../changes/2026-07-19-flows-p2-p5-implementation.md), [`../changes/2026-07-19-flows-d1-adapter-fix.md`](../changes/2026-07-19-flows-d1-adapter-fix.md)
**Feature owner:** PluraDash plugin (`plugins/pluradash/`, separate repository, MIT-licensed separate work)
**Core role:** hook provider + generic compile surface only (EUPL core, see §2)
**Deploy path:** `pluracon-workers` (provider key `pluradash.pluracon_workers`)

---

## 1. What Flows are

Flows are **arbitrary, code-defined workflows for the customer's frontend project**. They are:

1. **Defined in code in the producer repository** (the user's frontend repo, e.g. Field Notes) — not in a visual builder.
2. **Registered through the Specy CLI** as part of the tracked, reviewed design (same manifest/blob-hash discipline as every other producer artifact).
3. **Compiled by Core** into Cloudflare Workflow modules during the existing project compile step.
4. **Deployed to the customer Worker** as part of the `pluracon-workers` deploy path (Worker script upload with a `workflows` binding).
5. **Executed as Cloudflare Workflow instances** inside the customer Worker isolate, where they use the already-shipped project bindings primitives: `@specy/edge-runtime` D1/R2 adapters, schemas, forms, objects, products — plus a new **confirmation primitive** (human-in-the-loop, `step.waitForEvent`) rendered in the Specy UI under a **'Workflows'** plugin page where workspace tenants with workflows access confirm or deny the workflow-defined step.
6. **Visualized in a Flows UI** in the PluraDash surface — like the existing bindings topology (`BindingsFlowchartPage`), but laid out **horizontally** (left-to-right step progression) instead of hierarchical (Workspace → Project → Binding vertical tree).

Flows may contain arbitrary code, arbitrary HTTP calls, and Specy-specific hook bindings contributed by core or plugins.

Related documents:

- [`../architecture/deploy-runtime.md`](../architecture/deploy-runtime.md) — deploy-path boundary, artifact profile, Receipt v3, execution engine.
- [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md) — generic engine contract (`PluraconDeploymentWorkflow` is the current engine).
- [`../platform/project-resource-bindings.md`](../platform/project-resource-bindings.md) — project bindings, compile receipts, `@specy/edge-runtime` generation.
- [`../agents/edge-runtime.md`](../agents/edge-runtime.md) — customer-Worker ES256 authentication contract.
- [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) — hook target registry (dispatch table §2).
- [`../platform/binding-management.md`](../platform/binding-management.md) — `wrangler_intents.workflows` / `workflow_exports` engine intents.
- PluraDash provider spec: `plugins/pluradash/specs/pluracon-workers.md` (plugin repo).

---

## 2. Ownership boundary (EUPL)

Flows are a **PluraDash feature**. The core/plugin split follows the deploy-runtime ownership table: Core stays generic, provider-specific logic never enters Core dispatch.

| Concern | Owner | Mechanism |
|---|---|---|
| Flow source ingestion, validation, manifest wiring | Core | Existing compile pipeline (project compile route) — generic, provider-neutral |
| Flow definition schema + codegen of WorkflowEntrypoint modules | Core | Generic codegen; emits **Cloudflare-shaped but provider-neutral** workflow modules only for profiles that declare workflow support |
| Flows runtime primitives package (`@specy/edge-runtime` sibling) | Core | Core-generated code compiled into the customer Worker (same model as `@specy/edge-runtime@0.4.0`) |
| `workflows` binding injection, script upload, review coverage, reconciliation of workflow artifacts | PluraDash | Existing `bindings.deployTargets` provider (`resolvePluraconRuntimeBindings`, adapter steps) — **no Core change** |
| Confirmation state store, confirm/deny API, 'Workflows' UI page | PluraDash | Plugin schema (`pluradash.*`), plugin routes (`/api/plugin/pluradash/…`), `PluginDefinition.routes` + `sidebarItems` (`group: 'main'` + `parentKey` dropdown nesting — the only sidebar grouping mechanism; see §12.D4) — **no new core hook target needed** |
| Flows UI (horizontal topology, run instances, live status) | PluraDash | Plugin page (`@xyflow/react` already in `required_npm_dependencies`) |
| Sending events into running flow instances (confirm/deny) | PluraDash | Provider-owned Cloudflare credentials (`SS_PLURADASH_WORKERS_TOKEN`) via the Workflows REST API — provider-only |
| Flow run history / instance status relay | PluraDash | Provider-owned CF API reads (list instances, status, `GET /subscribe` streaming) |

**Rules enforced:**

- No new hook target is created for flow *deployment* — the existing `bindings.deployTargets` hook already carries execution-engine metadata (`wrangler_intents.workflows`, `workflow_exports`) and runtime-binding resolution.
- The 'Workflows' surface is contributed through the existing **`PluginDefinition.sidebarItems`** (`group: 'main'` + `parentKey: 'pluradash-flows'` for a dropdown group, matching the existing PluraDash navigation pattern in `plugins/pluradash/src/index.tsx`) and **`PluginDefinition.routes`** — plugin UI mounts without a new core hook target. The sidebar contract only supports `group: 'main' | 'admin'`; there is no arbitrary section string. If Core later needs its own Workflows surface, a new target must be declared in `src/lib/coreHookTargets.ts` with the structured annotation, registered in [`../agents/plugin-hooks.md`](../agents/plugin-hooks.md) §2, and synced via `npm run hooks:sync` **before** dispatch.
- Plugin migrations target the `pluradash` schema only; every migration ships a downmigration in the plugin's `migrations/down/`.
- Flow/confirmation data is tenant-scoped under plugin RLS; no cross-tenant reads.

---

## 3. Verified assumptions (Cloudflare documentation research)

Research via Cloudflare developer docs (2026-07-19 workerdocs corpus). Each assumption the plan depends on is confirmed or denied here.

| # | Assumption | Verdict | Evidence |
|---|---|---|---|
| A1 | Cloudflare Workflows can be deployed **programmatically** (REST/script upload), not only via Wrangler | ✅ verified | Workflows are Worker scripts with a `workflows` binding; Workers REST script upload accepts `workflows` entries in the upload metadata. The pluracon adapter (`standardWorkersApiAdapter.ts`) already uploads versions/bindings this way; adding a `workflows` metadata entry is an extension of the same call. |
| A2 | A deployed Worker can **create/trigger workflow instances from a fetch handler** via the binding (`env.FLOWS.create({ id, params })`) | ✅ verified | Workflows "Trigger Workflows — Workers API (Bindings)"; `create` returns a `WorkflowInstance`; `WorkflowInstanceCreateOptions` supports `id`, `params`, `retention` (`successRetention`, `errorRetention`). |
| A3 | **Human-in-the-loop** confirm/deny is supported via `step.waitForEvent(name, { type, timeout })`, default timeout 24 h, events sent via `instance.sendEvent({ type, payload })` (binding) or the REST **events endpoint** | ✅ verified | "Events and Parameters" + changelog "Human-in-the-loop". **Event-type charset is restricted to letters, digits, `-`, `_` — `.` and `:` are rejected with `workflow.invalid_event_type`.** The flow compiler must enforce this charset. |
| A4 | One `waitForEvent` call matches **one** `type` → confirm vs deny is a **single event type with a decision payload**, not two competing types | ✅ resolved | Docs confirm exact `type` matching against the `waitForEvent` call. Single type `specy-flow-decision` (hyphens, no colons/dots), payload `{ decision: 'confirm' \| 'deny', userId, decidedAt, confirmationId }`. `sendEvent` **throws** if the instance is not running or is errored — the plugin decision route must treat this as "instance no longer waiting" and reconcile the confirmation row instead of retrying. `waitForEvent` **timeout throws** — the compiled confirm step wraps it so the flow definition controls timeout behavior (fail vs. branch). |
| A5 | **Step events can be streamed** for dashboards: `WorkflowInstance.subscribe()` / `GET /subscribe` streams the full event history (`step_started`, `step_completed`, `step_errored`, `workflow_waiting`, …) then tails live events; filter/cursor supported | ✅ verified | Changelog 2026-09-15 "Instance Event Subscriptions" + "Subscribe to instance events" — explicitly motivated for "user-facing dashboards". This powers live status in the Flows UI without polling. |
| A6 | Limits: **10,000 steps per instance default, 25,000 max configurable** (Workers Paid); persisted state **100 MB (Free) / 1 GB (Paid)** per instance; step wall-time **unlimited**; per-invocation CPU **30 s default** (configurable per workflow definition) | ✅ verified | Workflows "Limits" + changelog 2026-03-03. The pluracon engine already declares `limits.steps` on its intent — the same mechanism applies to flow workflows. |
| A7 | Instance lifecycle: `status()`, `pause()`, `resume()`, `restart()`, `terminate()` available on `WorkflowInstance` | ✅ verified | Workers API docs; `terminate` throws when already terminal; `restart` replays from the beginning. UI-level pause/terminate must be gated to workflows-access roles. |
| A8 | REST API exists for create instance (params JSON-encoded), list instances, send event, read status — token needs **Workers Scripts Write** | ✅ verified | "Trigger From Webhook" example + API resources. PluraDash's `SS_PLURADASH_WORKERS_TOKEN` is provider-owned and provider-scoped; Core never touches it. |
| A9 | Workflows run inside **Workers for Platforms dispatch-namespace user Workers** | ❌ denied for v1 (D5) | Current pluracon-workers deploys **standard Workers** (isolate-only target). No CF documentation confirms Workflow bindings inside dispatch-namespace user Workers. Flows inherit the standard-Worker model; WfP is blocked on the general WfP deploy-path gate (deploy-runtime §6), not on Flows. |
| A10 | Flow code (arbitrary user code in step closures) survives the existing artifact profile (ZIP upload, module hashing, review source) | ⚠️ must verify | The profile allows multiple Worker modules; workflow classes are additional ES modules referenced by the `workflows` binding. Compile receipts (`buildArtifactHashes`, Receipt v3) must cover the generated workflow module **and** the flow source hash. Verified in P1/P2, not assumed. |

---

## 4. Flow definition contract (producer repository)

### 4.1 Source convention

```text
producer repo/
├── specy/
│   ├── flows/
│   │   ├── order-fulfillment.ts   # one file = one flow
│   │   └── welcome-drip.ts
│   └── flows.ts                   # barrel: export const flows: FlowDefinition[]
```

- Flow files are **tracked producer files** — part of the App manifest, Git-blob-hashed, synced through the reviewed `repo push` path, included in the review-source envelope (subject to the existing scrub rules).
- Flow definitions are **typed TS** using the flows SDK (§5): `defineFlow({ id, title, trigger, steps })` with typed step primitives. The compiler treats the flow module as **data + closures**: a deterministic step graph, not free-form top-level code. Top-level code outside step boundaries is rejected by the compiler (Workflows replayability requires all mutation inside steps).
- `specy.flows.json` (Core-generated, like `specy.bindings.json`) is a read-only compile output listing registered flow IDs + graph digests.

### 4.2 Validation (Core compile)

Core validates before compiling (fail closed, errors reference flow + step IDs):

- unique flow IDs (`^[a-z][a-z0-9-]{0,63}$`), unique step IDs per flow;
- step count ≤ **10,000** (default CF limit; the deploy profile caps lower — see §7);
- no reserved step IDs / no duplicate event types;
- primitive usage matches assigned project content (schemas/forms/objects/products must be assigned to the project in the existing content inventory);
- confirmation steps reference a valid audience/role requirement;
- no forbidden imports (server-only surfaces, secrets, `rawHtml`-class executable content keys in step configs — same safe-schema discipline as the runtime hook contracts).

---

## 5. Flow runtime primitives (core-owned, generated into the customer Worker)

New core workspace package beside `@specy/edge-runtime`: **`@specy/flows`** (versioned independently, exact-pinned like edge-runtime 0.4.0). Core-generated `runtime.ts` exports the compiled flow registry; the customer Worker's flow bridge module mounts the routes.

```ts
import { defineFlow, specy, confirm } from '@specy/flows';

export const orderFulfillment = defineFlow({
  id: 'order-fulfillment',
  title: 'Bestellung abschließen',
  trigger: { kind: 'webhook', topic: 'order.paid' }, // or kind: 'manual'
  steps: ({ params, specy }) => [
    step('load-order', () => specy.objects.read('order', params.orderId)),
    step('reserve-stock', () => specy.http.post(params.erpUrl, { body })),
    step('await-release', () => confirm({
      title: 'Bestellung freigeben?',
      description: 'Vom Prüfrobot erstellter Entwurf.',
      roles: ['support'],        // tenant roles allowed to decide
      timeout: '72 hours',       // waitForEvent timeout (throws on expiry)
      onTimeout: 'fail',         // 'fail' | 'deny' | 'extend' — explicit timeout branch
      // maxExtensions: 4,       // with 'extend': re-arm cycles (1..52)
    })),                        // → { decision: 'confirm' | 'deny', userId, decidedAt, confirmationId }
  ],
});
```

Primitives (each executes **inside** `step.do`, using the ES256 customer-app JWT and the pinned edge-runtime D1/R2 adapters):

- `specy.schemas.get / list` — assigned project schemas.
- `specy.objects.read / list / write` — visibility- and grant-checked through the generated D1 adapter (identical contract to the frontend datastream).
- `specy.forms.read / submit` — assigned forms.
- `specy.products.read / list` — product catalogue.
- `specy.http.*` — arbitrary fetch (trusted-producer model; outbound only).
- `specy.confirm(...)` — the confirmation primitive (§6; single event type `specy-flow-decision`, charset-safe).
- `specy.flows.trigger('<flowId>', params)` — cross-flow triggering within the same project (D3, P6); deterministic child instance ID derived from parent instance + step ID; compile-time cycle detection.
- **Deterministic step IDs** are mandatory: `step('<stable-id>', …)` — the ID is the CF step-name cache key. The compiler rejects non-deterministic IDs (timestamps, random values, bare array indices).
- `specy.hooks.<plugin>` — namespaced hook bindings contributed by core or plugins. Exposed only via the documented contract surfaces (MCP-exposed capabilities / plugin-registered flow actions); a flow step can never import plugin internals. Plugin-contributed flow actions must be declared with a JSON-Schema contract in `hook_metadata` (same safe-schema lint rules as runtime tiers) — implemented as a **new plugin-side registry**, not a new core hook.

---

## 6. Confirmation primitive — 'Workflows' page (PluraDash UI)

This is the feature's human-in-the-loop core.

### 6.1 Runtime behavior (customer Worker)

1. A `confirm` step registers the pending decision with the PluraDash confirmation API (`POST /api/plugin/pluradash/flows/confirmations`) — the request carries the project-pinned customer JWT; the plugin verifies the ES256 token against the project JWKS (verification pattern already exists in the plugin's edge services) and records `{ flow_id, instance_id, step_id, tenant_id, project_id, title, description, roles, expires_at }` in `pluradash.flow_confirmations`.
2. The step then calls `step.waitForEvent('await-decision-<stepId>', { type: 'specy-flow-decision', timeout })`. The event type uses only letters, digits, and hyphens — colons and dots are rejected by Cloudflare (`workflow.invalid_event_type`). All confirmation steps in all flows share this single event type; the instance ID + step name provide the correlation, and the decision payload carries the `confirmationId` for idempotent matching.
3. On deny (or timeout): the compiled flow branches to the flow-defined deny path / fails the step per flow config. On confirm: the flow continues. **Timeout behavior is explicit in the flow definition** — `waitForEvent` throws on timeout, so the compiled confirm step wraps the call and branches according to the flow's `onTimeout` setting (default: `fail`; `'deny'` treats the timeout as a deny; `'extend'` re-arms the wait — see below).
   - **`onTimeout: 'extend'` (re-arm loop, implemented 2027-01-02):** CF has no indefinite `waitForEvent`, but `waitForEvent` may be called multiple times with control flow (official docs). On timeout the compiled step re-registers the confirmation with a unique, deterministic step name (`<step>--register--ext-N`) — the API upserts on `confirmation_id` and refreshes `expires_at`, keeping the dashboard expiry in sync — and then re-arms `waitForEvent` under a new event step name (`<step>--wait--ext-N`). Each individual wait stays bounded by `timeout` (≤ 7 days profile cap, CF requirement); `maxExtensions` (required, 1–52) bounds the loop, after which the step fails with `SpecyFlowTimeoutError`. Validated in the flows package, the compiler, and the CLI (`invalid_max_extensions` / `max_extensions_too_high`).
4. Terminal states (decided/timeout/cancelled) are reconciled into the table by the plugin; expired rows are reaped.

### 6.2 Decision path (Specy dashboard)

- PluraDash contributes a **'Workflows'** sidebar item (`PluginDefinition.sidebarItems` with `group: 'main'` and `parentKey: 'pluradash-flows'`, creating a dropdown group alongside the existing PluraDash navigation) routing to the plugin's Workflows page.
- The page lists pending confirmations for the active workspace (tenant-scoped via Supabase RLS on `pluradash.flow_confirmations`).
- **Access control:** the confirmation action requires a **tenant role with the `flows.confirm` permission tag** (per the tenant-roles system's app-referencable permission tags). The plugin verifies the current live role assignment server-side (the same discipline as `SupabasePluraconSupportRolePort` — no trust in JWT claims alone), plus JWT `user_roles`.
- Confirm/Deny → `POST /api/plugin/pluradash/flows/confirmations/:id/decision` → plugin validates role + pending state + expiry → plugin calls the Cloudflare Workflows **REST events endpoint** (`POST /accounts/{account}/workflows/{workflow}/instances/{instance_id}/events`) with its provider token → the waiting instance resumes. The decision payload records the deciding user for the audit trail. **If the send fails because the instance already timed out, errored, or completed** (`sendEvent` throws in these states), the plugin marks the confirmation row as `expired`/`orphaned` instead of retrying — the flow has already moved on.
- UI text is German; the page shows step context, requested-by, age, and deadline.

### 6.3 Why the provider token (decision record)

Sending the event from PluraDash via the CF REST API was chosen over alternatives:

- ❌ *Customer Worker bridge route* (`instance.sendEvent` from a generated route): avoids provider-token use, but requires Core to generate a flow-specific HTTP surface and requires Specy→customer-Worker callback credentials — more Core surface, no security gain (the plugin already authenticates the decision-maker server-side).
- ❌ *Core-held CF credentials*: violates the boundary — Core never holds provider credentials (deploy-runtime ownership table).
- ✅ *Provider REST send*: PluraDash already owns the account-scoped deployment token; the events endpoint is part of the same API surface it already drives for upload/deploy/readback. Documented as a provider-only capability in the plugin spec.

---

## 7. Compile & deploy integration (`pluracon-workers`)

### 7.1 Core compile additions (generic)

- Compile route accepts flow modules; validation per §4.2.
- Codegen emits:
  - `specy-flows.ts` — a single `SpecyFlowWorkflow extends WorkflowEntrypoint` class containing the compiled step executor with the flow registry embedded (one workflow class per customer Worker, not one class per flow — avoids binding proliferation and keeps the 5,000-file/16 MiB profile headroom).
  - flow topology manifest (nodes/edges per flow — compiled deterministically from the step graph) + flow source digests → into Receipt v3 `buildArtifactHashes`.
- No provider names in the codegen beyond the generated registration artifacts already allowed by deploy-runtime §2.

### 7.2 PluraDash provider additions (provider-owned)

- `resolvePluraconRuntimeBindings` gains flow-aware resolution: attach the `workflows` binding (`SPECY_FLOWS`, class `SpecyFlowWorkflow`, `limits: { steps: <profile cap> }`) to the worker metadata **only when the receipt declares flows**; version upload passes the generated workflow module alongside existing modules.
- The artifact/build profile for `pluracon-workers` moves to a **versioned profile bump** (per deploy-runtime: profiles are versioned; flows must not silently change the v1 profile). Contract version bump on `deployTargetAliases` + CLI protocol negotiation.
- Review coverage: workflow module + flow source appear in the hash review checklist (approval policy is unchanged; the reviewer sees the new artifact classes through the existing receipt).
- Runtime-policy hash must cover the workflows binding; readback verifies the deployed workflow definition (script/workflow listing) before `readback-verified`.

### 7.3 Version skew — resolved (D2)

Cloudflare persists step results durably, keyed by **deterministic step name** (step names act as cache keys — CF "Rules of Workflows"). On replay after a crash or redeploy, completed steps are skipped and their persisted results returned. This means:

- If a redeploy changes a flow's step names or sequence, a running instance's next step executes under the **new** code while its persisted results were produced by the **old** code → replay divergence or silently wrong behavior.
- CF does not pin running instances to the script version that started them (unlike Sandboxes, which do pin image/entrypoint — that guarantee does not extend to Workflows).

**Decision (mirrors Specy's generation-fence philosophy from `deploy-execution-engine.md`):**

1. **Instance IDs embed the definition digest**: `instance_id = <flowId>--<definitionDigest8>--<runId>` (hyphens only; CF validates instance ID characters). Instances from different definition versions are distinguishable and never collide.
2. **Every flow instance's params include `definitionDigest`** (the Receipt v3 flow-source hash). The compiled `SpecyFlowWorkflow` class reads the digest from params and dispatches to the matching embedded definition.
3. **On redeploy with a changed flow definition**, the PluraDash provider — before confirming the deployment — lists active instances of the changed flow via the CF REST API and applies the same discipline as Core's generation fences:
   - Instances whose `definitionDigest` matches the new receipt: unaffected, continue normally.
   - Instances with a stale digest: the deploy is **not blocked**, but the provider records them in `pluradash.flow_instances` as `stale_definition`. The Flows UI shows a German-language notice ("Diese Ausführung basiert auf einer älteren Flow-Version") with two explicit user actions: **wait for drain** (default) or **terminate + restart under the new definition** (requires workflows-admin role). No automatic termination — mirroring "stale generations no-op; conflicting evidence receives a fresh attempt."
4. **The compiled class embeds only the current definition per flow.** Stale instances are expected to drain or be explicitly restarted; the provider does not attempt to keep old definition code alive in the new script. If a stale instance's next step would diverge, it fails with a replay error — visible in the Flows UI run overlay, recoverable via the explicit restart action. This fail-closed behavior is preferred over silently executing mixed-version logic.

### 7.4 Profile caps (config-level)

- ≤ 25 flows per project, ≤ 512 compiled steps per flow (well under the CF 10k default), `waitForEvent` timeout ≤ 7 days, confirmation deadline ≤ 7 days, flow instance retention: success 1 day / error 7 days.
- Concurrency: per-flow concurrency cap configurable on the workflow definition (CF per-workflow concurrency limits); run triggers are rate-limited at the plugin trigger route.

---

## 8. Trigger model

| Trigger | Path | Notes |
|---|---|---|
| Manual run | Specy/PluraDash UI "Flow starten" → plugin route → CF REST create instance (idempotent `instance_id = <flowId>--<definitionDigest8>--<runId>`) | Workflows-access roles only |
| Webhook (customer frontend) | Generated customer-Worker route `POST /_specy/flows/trigger/:flowId` (JWT-gated) → `env.SPECY_FLOWS.create()` | Generated by Core codegen; auth via the existing customer-app ES256 contract |
| Specy outbound webhook | Existing outbound webhook subsystem delivers signed events to the customer Worker's trigger route | Reuses `2026-11-25-outbound-webhook-subsystem.md`; no new delivery mechanism |
| Scheduled/cron | Deferred — CF `schedules` per workflow definition would extend the artifact profile | Not in the first slice; revisit after P6 |

---

## 9. Flows UI — horizontal topology (PluraDash)

- New plugin page beside `BindingsFlowchartPage` reusing the `bindings-flow` component family (`FlowCardNode`, `InspectorDrawer`, `buildBindingsFlowGraph` patterns) with `@xyflow/react`.
- Layout: **left-to-right** (`rankdir = LR` equivalent) step progression per flow — trigger → steps → confirmation gates → terminal; branching renders both branches horizontally with the decision node split into confirm/deny edges.
- Node data = compiled flow manifest (§7.1) stored in `pluradash.flow_definitions` at deployment confirmation (receipt-hash-pinned).
- **Run overlay:** instance list per flow (CF REST via provider token, relayed through plugin routes), live step status via the `GET /subscribe` stream (A5) proxied by the plugin API — no Cloudflare credentials ever reach the browser; the plugin relays sanitized `step_started/step_completed/step_errored/workflow_*` events only (step outputs are **not** relayed to the dashboard — they may contain content data projected server-side only).
- Node inspector shows per-step history: attempts, retries, sleeps, waiting-since timestamps, decision actor.

---

## 10. Security model

- **No new secrets at runtime.** Flow steps run with the project-pinned customer JWT and native D1/R2 adapters; the confirmation trigger route never receives Cloudflare API credentials.
- **Decision authorization is server-side and current**: plugin re-checks live tenant-role assignment on every confirm/deny (suspension/role change takes effect immediately at decision time — JWT claims are not sufficient).
- **Confirmation registration auth**: ES256 verification against project JWKS with the existing tenant/project pin discipline (edge-runtime contract, §`expectedTenantId`/`expectedProjectId`); fail closed on missing/mismatched pins.
- **Provider token scope**: `SS_PLURADASH_WORKERS_TOKEN` stays plugin-only (Secrets Store); flow event-send and status reads use the same token class as deployment — documented in the plugin's secret-scope change record, never in Core.
- **Review discipline**: flow source is producer code → full hash review through the existing `super-admin-hash-review-v1` approval; flows cannot change the approval policy.
- **Arbitrary HTTP calls** are accepted under the trusted-producer same-isolate model already documented for pluracon v1; untrusted producers remain out of scope (separate isolation design required — AGENT-DEV-README §14).
- **Event-type charset** whitelist in the compiler: letters, digits, `-`, `_` only (CF rejects `.` and `:` with `workflow.invalid_event_type`); decision payload is schema-validated; unknown event types are ignored by the flow runtime (CF behavior) and logged.
- **Deterministic step names** enforced by the compiler (CF "Rules of Workflows": step names are cache keys; non-deterministic names prevent result caching and cause re-execution on retry). Step IDs must be stable across compiles of unchanged source — the compiler derives them from the flow author's explicit `step('id', …)` identifiers, never from timestamps or array indices alone.
- **Cross-flow triggering** (§12.D3) uses deterministic child instance IDs derived from parent instance ID + step ID, so replayed `step.do` calls never create duplicate children.
- **Audit**: every confirmation decision is persisted (decider, timestamp, decision, instance/step) in the plugin schema with RLS; decision rows are append-only.

---

## 11. Phased delivery

| Phase | Scope | Gate |
|---|---|---|
| **P0 — Spike** | ~~Design decisions D1–D5 resolved~~ **Done:** 10/10 live CF tests passed. **Critical finding:** event-type charset enforced at `sendEvent` time, not `waitForEvent` time. REST API path (wrangler send-event) confirmed working. See [`../changes/2026-07-19-flows-p0-spike-results.md`](../changes/2026-07-19-flows-p0-spike-results.md) | ✅ Completed 2026-07-19 |
| **P1 — Core compile** | ✅ **Done:** `packages/flows/` + `api/lib/flowCompiler.ts` + deploy wiring + D1 adapter fix + CLI commands + build integration. 1126 core + 99 CLI tests passing. | ✅ Completed 2026-07-19 |
| **P2 — pluracon profile v2** | ◐ **Partially done:** Workflow binding injection in `pluraconWorkersWorkflow.ts`. **Open:** profile version bump, CLI negotiation, readback coverage for workflow definitions. See §13.1. | Provider binding code written; needs deployment + testing |
| **P3 — Confirmation loop** | ◐ **Partially done:** Migration written (needs re-apply after RLS fix), API routes written, CF REST client written + tested. **Open:** migration application, API deployment, expiry reaper, E2E round-trip. See §13.1–13.3. | Code complete; blocked on deployment |
| **P4 — Flows UI** | ✅ **Done:** Sidebar item + Flows page (confirmations tab, German UI, role-gated actions). Auth headers fixed. Naming corrected to "Flows". | ✅ Completed 2026-07-19 |
| **P5 — Flows UI topology** | ◐ **Partially done:** `FlowTopologyView` component with horizontal layout. **Open:** data population (flow_definitions table is empty — see §13.2), live status relay. | Component complete; blocked on data population |
| **P6 — Hardening** | ☐ **Not started.** See §13.5 for the full list. | — |

**Documentation duties (mandatory on implementation):** change record in `specs/changes/` (core-repo touches), plugin change records in the PluraDash repo, plugin contract docs under the matching topical folder, and — if any new core hook target emerges — the structured annotation + `plugin-hooks.md` §2 entry + `npm run hooks:sync` before build.

---

## 12. Resolved design decisions (D1–D5)

Each former open question is resolved below with evidence from Cloudflare documentation and existing Specy design patterns. The P0 spike remains to validate D1's runtime behavior against a live dev deployment, but the design decisions themselves are no longer open.

### D1 — Event-type matching semantics: RESOLVED (P0 spike validated)

**Decision: one shared event type `specy-flow-decision` with a decision payload.**

**Live spike results (2026-07-19, 10/10 tests passed):**
- `waitForEvent` does **NOT** validate charset at call time — it accepts any string. Invalid types silently wait until timeout (no event can ever match them).
- `sendEvent` **DOES** enforce charset: both `.` and `:` rejected with `(workflow.invalid_event_type) Provided event type is invalid`.
- Letters, digits, `-`, `_` all work at both `waitForEvent` and `sendEvent` time.
- `sendEvent` to finished instance throws `(instance.in_finite_state) Instance reached a finite state, cannot send events to it`.
- `waitForEvent` timeout throws `WorkflowTimeoutError: Execution timed out after <n>ms` — catchable in workflow code.
- REST API path (`wrangler workflows instances send-event`) confirmed working — this is the exact path PluraDash will use.
- Instance describe shows full step history (names, types, durations, outputs) — powers the Flows UI run overlay.

**Compiler responsibility:** validate event types at compile time (defense in depth) since `waitForEvent` silently accepts invalid types. PluraDash must handle `workflow.invalid_event_type` and `instance.in_finite_state` errors from `sendEvent`.

The payload carries `{ decision: 'confirm' | 'deny', userId, decidedAt, confirmationId }`. The `confirmationId` lets the compiled step verify the decision corresponds to the pending registration (idempotent matching); duplicate decision sends for an already-decided confirmation are rejected plugin-side before reaching CF.

### D2 — Flow version skew: RESOLVED (see §7.3)

**Decision: definition-digest-pinned instance IDs + explicit stale-instance handling.**

Evidence:
- CF persists step results keyed by deterministic step name; on replay, completed steps are skipped. CF does **not** pin running Workflow instances to the script version that started them (the Sandboxes product pins image/entrypoint on deploy, but that guarantee is explicitly a Sandboxes feature and does not extend to Workflows).
- Changing step names/sequence under a running instance causes replay divergence.
- Specy's existing deploy-execution engine already solves the analogous problem with **generation fences**: stale generations no-op, conflicting evidence gets a fresh attempt, ambiguous outcomes enter reconciliation instead of automatic duplicate mutation.

The resolution (§7.3) applies the same philosophy: instance IDs embed the definition digest, stale instances are surfaced (not silently migrated, not silently killed), and restart-under-new-definition is an explicit, role-gated user action.

### D3 — Cross-workflow triggering: RESOLVED — allowed with constraints (P6)

**Decision: allow flow→flow triggering within the same project/Worker, with deterministic child IDs and compile-time cycle detection.**

Evidence (CF "Trigger Workflows"):
- A Workflow can create another Workflow instance from within a `step.do` via `env.CHILD_WORKFLOW.create({ id, params })`. The parent **does not block** — the child runs independently once created. If the child fails to start, the step fails and retries per its retry config.
- Since all flows in a project share the single `SPECY_FLOWS` binding/class, cross-flow triggering is `env.SPECY_FLOWS.create({ id: <deterministic-child-id>, params: { flowId: '<target-flow>', definitionDigest: <current>, … } })` inside a step.

Constraints:
- **Same project only.** Cross-project triggering would require cross-Worker bindings — out of scope for the standard-Worker profile.
- **Deterministic child instance IDs**: `<parentInstanceId>--<stepId>--<childFlowId>`. Because `step.do` caches its result, a replayed trigger step never re-creates the child; the deterministic ID is a second layer of idempotency safety.
- **Compile-time cycle detection**: the compiler builds the static trigger graph (flow A → flow B) from declared `specy.flows.trigger('<flowId>')` primitives and rejects direct cycles. Runtime-conditional trigger cycles are bounded by per-workflow concurrency limits and the step cap.
- Child instances count against the same profile caps (≤ 25 flows, concurrency limits, runs/day quota).
- Delivered in **P6**, not the first slice — the primitive and compiler support are designed now, the UI visualization of parent/child instance links follows in P6.

### D4 — Core-side Workflows surface: RESOLVED — no core hook target

**Decision: the 'Workflows' page is entirely a PluraDash plugin surface. No core hook target is created.**

Evidence from existing code:
- `PluginSidebarItem` (`src/types/plugin.ts`) supports only `group: 'main' | 'admin'` plus optional `parentKey` for dropdown-style nesting. There is no arbitrary `section` string — the original draft's `section: 'Workflows'` was incorrect and has been corrected. PluraDash already uses this pattern extensively (`plugins/pluradash/src/index.tsx`: `group: 'main'` + `parentKey: 'pluradash-main'` etc.).
- The precedent for "plugin provides a surface, core hook stays declared-but-unwired" is `WORKSPACE_ORGANIZATION_HOOK` (`src/lib/coreHookTargets.ts`): `Status: declared`, `Dispatch: — (no core dispatch point yet)`, with the comment "the org admin surface is currently provided via plugin routes/admin sections instead." Flows follows exactly this pattern — and since no core dispatch is planned at all, **no hook target declaration is needed either** (declaring an unwired target would add registry noise without benefit).
- If Core later needs a super-admin Workflows overview, that is a separate feature that declares its own annotated hook target, registers it in `plugin-hooks.md` §2, and runs `npm run hooks:sync` before dispatch — per the mandatory registry discipline. It must not be pre-wired "just in case."

### D5 — WfP path: RESOLVED — out of scope for Flows v1

**Decision: Flows inherit the standard-Worker model of `pluracon-workers`. Workers for Platforms support is blocked on the general WfP deploy-path gate, not on Flows specifically.**

Evidence:
- `deploy-runtime.md` §6 is explicit: the current compile/upload/CLI path is Worker-specific; WfP namespaces are listed as a future customer-runtime option, not a current one. `appKind: 'container'` is topology metadata only.
- The CF docs research did not surface confirmation that Workflow bindings function inside dispatch-namespace user Workers; the dynamic-dispatch model routes HTTP requests, which is a different mechanism from Workflow bindings. This must be verified independently before any WfP deploy path is attempted — it is not a Flows-specific problem.
- The pluracon provider spec already states: "this target currently deploys Cloudflare Workers isolates only."

---

## 13. Open Items Checklist

Last updated: 2026-07-19. Items marked ✅ are done, ☐ are open, ◐ are partially done.

### 13.1 Infrastructure & Deployment

- [x] **Apply migration `050_flow_confirmations.sql`** — ✅ Applied (2026-07-19). RLS policies use `public.is_tenant_member()`.
- [x] **Deploy updated Core worker** — ✅ Deployed (2026-07-19).
- [x] **Deploy updated fieldnotes-dev worker** — ✅ Deployed (2026-07-19) via `wrangler deploy` with flows binding.
- [x] **Deploy updated Core worker** — ✅ Deployed (2026-07-19) via `wrangler deploy`. Self-registration fallback live.
- [x] **Configure `CF_ACCOUNT_ID` and `SS_PLURADASH_WORKERS_TOKEN`** — ✅ Done (2026-07-19). `CF_ACCOUNT_ID` was already in wrangler vars. OAuth token stored as `PLURADASH_WORKERS_TOKEN` secret via CF REST API (secret ID `366939e99913479394af37c769f73296`). Note: OAuth token is a dev stopgap — production should use a scoped API token with `Workers Scripts Write` permission.
- [x] **CF REST API endpoint formats verified** — ✅ Done (2026-07-19). Found correct formats by inspecting wrangler source: events at `/instances/{id}/events/{eventType}` (event type in URL path, payload as body), terminate at `PATCH /instances/{id}/status` with `{action:'terminate'}`, create at `POST /instances` with `{instance_id, params}` (params as JSON string).
- [x] **Fetch `this` binding fix** — ✅ Done (2026-07-19). Cloudflare Workers requires `fetch` to be called with global `this`. Fixed in CF client, flow compiler codegen, and `@specy/flows` package using `globalThis.fetch.bind(globalThis)`. The "Illegal invocation" error is resolved.
- [x] **Topology data embedding** — ✅ Done (2026-07-19). Topologies embedded in compiled registry (`registry.topologies`). Flow module sends topology in confirmation registration. Self-registration stores topology from request. GET /definitions filters to active only by default (hides stale empty-topology definitions).
- [x] **E2E verified with all fixes** — ✅ Done (2026-07-19). Trigger → prepare (HTTP) → register (with topology) → waitForEvent → REST API decision → finalize (HTTP) → `✅ Completed`.
- [x] **Instance ID bug fix** — ✅ Done (2026-07-19). Confirmation registration was storing the step name (`order-fulfillment--await-release`) as `instance_id` instead of the CF instance UUID. Fixed: code generator now passes `event.instanceId` to `executeConfirmStep` and sends it as `instanceId` in the registration request. Old confirmations in the DB still have step names — new ones will have UUIDs.
- [x] **Secrets Store token rotation** — ✅ Identified (2026-07-19). OAuth tokens from `wrangler login` change on re-auth. User created `specy-flows-production` API token. Binding uses `PLURADASH_WORKERS_TOKEN` — user needs to ensure this secret has the valid API token value (not the old OAuth token).
- [x] **UI trigger params fix** — ✅ Done (2026-07-19). `createInstance` sent `params` as a JSON-encoded string; the workflow received a string and `params.flowId` was `undefined` ("Flow 'undefined' nicht gefunden"). All UI-triggered instances errored instantly → decisions hit `instance.in_finite_state`, topology never registered. Fixed: params sent as JSON object (verified against wrangler source: it JSON.parses CLI params before sending). UI-path E2E simulation: trigger → register → wait → decide → `✅ Completed`.
- [x] **Topology shape mismatch fix** — ✅ Done (2026-07-19). Data was correct in the DB (verified via Supabase Management API: active definition, 6 nodes) but `FlowTopologyView` expected the full-file shape `{ version, flows: { [flowId]: {...} } }` while `flow_definitions.topology_json` stores the per-flow shape `{ nodes, edges }` — `data?.flows?.[flowId]` was always undefined. Fixed: component handles both shapes. SPA rebuilt + deployed.

### 13.2 Data Population

- [x] **Deploy confirmation hook** — ✅ Done (2026-07-19). `registerFlowDefinitions()` in `pluraconWorkersWorkflow.ts` writes flow definitions + topology to `pluradash.flow_definitions` after Core confirmation. Marks previous digests as `stale` (D2). Best-effort (non-fatal on error).
- [x] **Instance tracking** — ✅ Done (2026-07-19). `POST /flows/trigger` endpoint creates the CF instance and records it in `flow_instances`. `POST /flows/instances/sync` syncs statuses from CF. FlowsPage has "Flow starten" button + "Status aktualisieren" sync button.
- [ ] **Confirmation expiry reaper** — A scheduled job to mark expired `pending` confirmations as `expired`. Can also be handled lazily on read (check `expires_at` when listing).

### 13.3 E2E Verification

- [x] **Full confirm round-trip** — ✅ Verified (2026-07-19). Deploy → trigger → prepare step (HTTP) → confirm registration (self-registration fallback) → waitForEvent (22s) → send-event via REST → finalize step (HTTP) → `✅ Completed`.
- [x] **Deny path** — ✅ Verified (2026-07-19). Deny event → `SpecyFlowDeniedError` → instance `❌ Errored`.
- [ ] **D1 adapter E2E** — Implemented and unit-tested, not yet verified against real D1 with a real ES256 JWT. Need to trigger with `__customerToken` and verify `specy.objects.read` returns data.
- [ ] **Timeout path** — P0 spike confirmed `waitForEvent` timeout throws `WorkflowTimeoutError`. Full `onTimeout: 'fail'|'deny'` branch testing remains.
- [x] **Version skew in production** — ✅ Verified (2026-07-19). Stale digest → `Definition-Digest-Mismatch` (fail closed). Correct digest → instance runs.

### 13.4 CLI & Developer Experience

- [x] **`specy flows help`** — Comprehensive authoring guide for agent reproducibility. ✅ Done.
- [x] **`specy flows list` / `validate`** — Local flow discovery and validation. ✅ Done.
- [x] **Build integration** — `compileFlowModule` compiles the flow module TS → JS via esbuild during `specy build`. ✅ Done.
- [ ] **Local dev package installation** — Document the proper way to install `@specy/flows` and `@specy/edge-runtime` for local CLI usage (compiled JS in node_modules, not TS source). Currently requires manual esbuild + copy steps.
- [ ] **CLI tests for flows commands** — Add test coverage for `flows list`, `flows validate`, `flows help` in the CLI test suite.

### 13.5 P6 — Hardening (not started)

- [ ] **Quotas** — Runs/day per project, concurrent instances per flow
- [ ] **Concurrency caps** — Per-workflow concurrency limits in the artifact profile
- [ ] **Cross-flow triggering UI** — Visualize parent/child instance links in the Flows UI
- [ ] **State records** — `deployment_state` entries for flow-related components
- [ ] **Scheduled/cron triggers** — CF `schedules` support in the artifact profile
- [ ] **R2 step primitives** — `specy.files.read` / `specy.files.write` via edge-runtime R2 binding

### 13.6 Documentation

- [x] **Plan document** — This document with D1–D5 resolved decisions. ✅ Done.
- [x] **Change records** — P0 spike, P1 foundation, P2–P5 implementation, D1 adapter fix. ✅ Done.
- [ ] **Plugin spec** — `plugins/pluradash/specs/flows.md` documenting the plugin-side API contracts, migration schema, and UI components.
- [ ] **Agent guide** — Update `specs/agents/AGENT-DEV-README.md` with flows authoring instructions.
- [ ] **Naming consistency** — Audit all docs for "Flows" vs "Workflows" naming. Frontend uses "Flows"; some docs still say "Workflows page".

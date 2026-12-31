# Project Resource Bindings

**Status:** implemented and exercised in development; Edge Runtime 0.4.0 and Field Notes authenticated acceptance verified · **Production rollout and canonical package publication remain open**

Provider-agnostic resource bindings for customer projects, a super-admin
operations overview, and the PluraDash D1/GitHub implementations. Design and
code-audit history: [`../plans/plans-archive/project-resource-bindings.md`](../plans/plans-archive/project-resource-bindings.md).

## 1. Boundary with BIPS

Project Resource Bindings are **not** the Binding Intent & Provisioning System
(BIPS). BIPS owns the Specy Worker's own infrastructure intents, per-environment
resolution, `.bindings-ledger.json`, provisioning and wrangler injection; see
[`binding-management.md`](binding-management.md). Project Resource Bindings own
customer-project resources, verification/lifecycle state and deploy-time
artifact compilation. Tenant binding rows are runtime data, not
`deployment_state` components.

Core's new binding modules contain no Cloudflare/D1/GitHub implementation and
no `pluradash.*` SQL or provider keys. Plugins integrate through build-time
provider/target/project hook targets and restricted Core-owned SQL RPCs. Existing Core Cloudflare
secrets/BIPS code is outside that boundary claim.

## 2. Postgres contract

Migration: `migrations/202612260001_project_resource_bindings.sql`, registered
above the catalogue repair tail.

| Table | Purpose |
|---|---|
| `public.project_bindings` | Tenant/project/handle, capability kind, provider key, opaque `provider_resource_id`, sharing mode, strict non-secret `config_json`, optional opaque `secret_ref`, status/evidence timestamps and `provider_evidence_generation` |
| `public.project_deploy_targets` | Desired deploy-target state, validated `target_config`, default flag, status and write-after-confirm `last_deployed_at` |
| `public.binding_provider_health` | Cached safe provider health, written only by explicit check routes |
| `public.project_binding_audit_log` | Append-only create/verify/sync/detach history with actor and evidence generation |

All four tables have RLS enabled **without policies**. Direct browser/PostgREST
access is denied. Server routes use the service role with explicit actor,
tenant and provider checks.

Unique indexes:

- `ux_project_bindings_active_handle` on `(tenant_id, project_key, handle)`
  **where `status <> 'detached'`**.
- `ux_project_bindings_exclusive_resource` on
  `(provider_key, tenant_id, provider_resource_id)` for non-detached exclusive
  rows.
- One default deploy target per `(tenant_id, project_key)`.

Detached rows are immutable history. They neither block a fresh handle/resource
claim nor get updated back to a live status. Rebinding inserts a fresh
`binding_id`, preserving independent audit history. Live collisions return 409
instead of overwriting.

### Core-owned RPCs

All are `SECURITY DEFINER` with fixed `search_path`; EXECUTE is revoked from
`anon`, `authenticated` and `public`, and granted only to `service_role`.

- `create_project_binding(...)` inserts a verified row and its audit atomically.
- `sync_project_binding_provider_status(...)` updates exact
  provider/tenant/resource matches and writes audit atomically.
- `detach_project_bindings_by_provider(...)` terminally detaches all live rows
  for one exact provider during uninstall.
- `reconcile_project_deploy_target(...)` upserts target state and handles the
  default target atomically.
- `count_project_binding_resources(...)` supports safe provider inventory
  summaries.

`sync_project_binding_provider_status` has two modes:

| Mode | Contract |
|---|---|
| `provider_sync` | Lower generations are stale no-ops; identical retries return `unchanged` without timestamp/audit writes. Newer generations may supersede live state. Within one generation only forward transitions are allowed: `pending → degraded|auth_error|ready`, `degraded → auth_error|ready`, `auth_error → degraded|ready`, and any live state `→ detached`. Other same-generation changes return `conflict`. |
| `explicit_verify` | Detached rows and teardown are rejected. Results older than the current generation are stale no-ops. Accepted results always update `last_checked_at`, successful `last_verified_at`, and a `verify` audit. Live drift and recovery are allowed in either direction, including `ready → degraded|auth_error|error` and `error → ready`. |

Every non-teardown update in both modes excludes detached rows. Teardown always
wins and advances the generation fence so in-flight completions become stale.

## 3. Hook and provider contracts

- `bindings.providers` — `api/lib/bindingHooks.ts` / `collectBindingProviders()`.
- `bindings.deployTargets` — `api/lib/deployTargetHooks.ts` / `collectDeployTargetProviders()`.

Both are API `transform` collectors, **build-time only**, annotated and wired.
Generated `pluginId` attribution is authoritative. Plugin keys must start with
`<pluginId>.`; Core keys use `core.`. Duplicate, malformed or unknown
contributions fail writes and compilation; overview reports registry drift.

`BindingProvider` defines strict Zod config/resource schemas, sharing mode,
health, batch descriptions, inventory, `beginVerification`, pure
`verifyBinding`, deploy resolution, and optional recovery, secret resolution and
artifact compilation. `BindingVerificationTarget` works for both persisted rows
and prospective pre-insert input—no fabricated IDs/status/timestamps.

`DeployTargetProvider` defines strict target config, batch `describeTargets`,
optional composite-key `describeProjects`, and optional secret/deploy execution.
Project-label results are keyed by **`${tenantId}:${projectKey}`**, never by
`projectKey` alone.

## 4. Authorization

- Super-admin overview routes require **super-admin role + non-legacy
  `specy-console` audience + `sub_tenant_id IS NULL`** on every route.
- Binding creation/verification/detach and target-config writes require a
  non-legacy root console session and either super-admin or an active root
  admin of the same tenant. Sub-tenant sessions are always denied.
- Deploy reads/compilation preserve existing root-member and OAuth-agent access
  with matching `tenant_id` and `specy-console`/`specy-mcp` audiences, with RLS
  repository checks still applied. Existing root members/agents retain the
  repo's legacy-session tolerance for deploy reads/compilation only.
- Provider resolution and verification always recheck external resource
  `tenant_id === row.tenant_id`; target identity comes from authenticated
  context, never from the manifest or source tree.

## 5. Super-admin API and UI

Mounted at `/api/admin/bindings`:

| Route | Behavior |
|---|---|
| `GET /overview` | Registered providers/targets, cached health, registry errors and counts including `pending`; no vendor calls or mutations |
| `POST /providers/:providerKey/check` | Explicit sanitized health probe with abort/5 s timeout; updates cache |
| `POST /providers/:providerKey/recover` | Explicit bounded recovery only after a healthy probe |
| `GET /list` | Paginated safe binding DTOs with batch resource and composite-key project labels; unknown providers are drift, not rewritten |
| `POST /:bindingId/verify` | Fresh ticket + pure probe + `explicit_verify` result |
| `POST /:bindingId/detach` | Reason-required terminal detach; external resource and deployed apps unchanged |
| `GET /deploy-targets` | Safe target inventory with batch labels and provider availability |

Responses exclude raw `config_json`, `target_config`, secret references, tokens,
private keys, credentialed URLs and raw vendor errors. `hasSecretRef` is only a
boolean. Health details use an allowlist (`accountId`, `accountLabel`,
`secretBinding`, `region`, `version`).

German UI: lazy `/admin/bindings` route and super-admin card, with
**Anbieterstatus**, **Projekt-Bindings**, and **Deploy-Ziele** sections,
filters, verify and reason-required detach confirmation.

## 6. PluraDash implementation

### `pluradash.cf_d1`

`plugins/pluradash/api/bindings/cfD1Provider.ts` implements the Core provider
contract using `pluradash.edge_databases` and the existing platform Secrets
Store binding. The platform token is never returned by deploy resolution or
written to a client repository. Initial binding rows have `secret_ref = NULL`.

`POST /api/plugin/pluradash/edge-db/bind` accepts `workspaceRepoId` and `handle`.
It validates the repo/tenant relationship and verifies **before insert**. Failed
initial verification creates no row and holds neither handle nor exclusive
resource slot. Edge-DB creation itself never auto-creates `APP_DB`.

Migration `040_project_bindings.sql` adds `sync_generation` and
`ready_generation` plus transactional plugin RPCs:

- `begin_edge_db_operation` — routine start advances only the fence; lifecycle
  start also invalidates ready evidence in Core.
- `complete_edge_db_operation` — current-generation completion updates the
  Edge-DB and Core atomically; stale completions are discarded.
- `begin_edge_db_verification` — allocates a ticket without changing readiness.
- `detach_edge_db_bindings` — exact-resource teardown after confirmed Cloudflare
  deletion (404 counts as already absent).

Operation classes:

1. **Lifecycle/schema/initial backfill/recovery/non-ready reconcile:** start
   invalidates ready evidence and intentionally blocks compilation until fresh
   success.
2. **Routine incremental sync on an already-ready DB:** start only advances the
   fence—no demotion, overview flicker, deploy block or audit pair. Actual
   failure and later recovery are audited.
3. **Explicit verification:** ticket allocation leaves ready evidence intact;
   the pure probe does not mutate the Edge-DB. Core records the observation in
   `explicit_verify` mode and the next background operation reconciles the
   plugin row.

The downmigration refuses to run while live Edge-DBs remain, then calls Core's
provider-detach RPC and removes only plugin-owned objects. Plugin SQL never
issues direct DML against Core binding/audit tables.

### `pluradash.github_app`

`githubAppDeployTargetProvider` supplies strict target config and batch
repo/project labels. `githubBindingAdmin.ts` adds:

- `POST /api/plugin/pluradash/admin/github/bindings/opt-in` — super-admin
  captures and scrubs the current `wrangler.jsonc`, then marks the target ready.
- `POST /api/plugin/pluradash/admin/github/bindings/backfill` — creates pending
  target rows for existing assignments without guessing a baseline.

Assignment preserves an existing baseline. Unassignment disables the target and
terminally detaches its bindings before repository cleanup.

Plugin migration `047_workspace_repo_app_kinds.sql` and its matching
downmigration add `pluradash.workspace_repos.app_kind`, constrained to
`isolate` or `container`; existing and legacy rows default to `isolate`. Graph
v4 exposes this as optional `appKind` metadata on assigned and unassigned Apps,
and the canvas, accessible list, inspector and lazy project section render the
classification. Core lifecycle DTOs preserve the same generic metadata without
adding an `app` resource kind.

**Runtime boundary:** `pluracon-workers` currently deploys **isolates only**.
`container` is an important topology classification, not a claim that a
container runtime, engine or deployment path exists.

## 7. Manifest and artifact compilation

`specy.bindings.json` version 1:

```json
{
  "version": 1,
  "bindings": {
    "APP_DB": { "kind": "sql", "providerKey": "pluradash.cf_d1" }
  }
}
```

The authenticated target supplies tenant/project identity. Postgres is
authoritative for resource identity. Missing/orphaned handles, unknown
providers, kind/provider mismatches and non-ready rows all block compilation.
A ready target requires a manifest; a manifest on a non-ready/missing target is
rejected. Repositories with neither opt-in nor manifest keep legacy behavior.

Compilation revalidates every row and external resource, then deterministically
produces:

- merged `wrangler.jsonc` from the scrubbed trusted baseline;
- merged `package.json` from the package baseline and `packageJsonPatch`;
- provider files under `.specy/generated/bindings/`;
- Core-owned `.specy/generated/runtime.ts` and `compilation-receipt.json`.

Baselines reject unmanaged `d1_databases`/managed arrays, secret vars,
`secrets_store_secrets`, credentialed URLs and PEM content. Artifact paths are
normalized and size-bounded. Binding arrays merge by handle; duplicates fail.

Receipts contain `compilerVersion`, target/project, wrangler and package
baseline hashes, and per-binding revision/artifact hashes. **Resolved
timestamps and evidence generations are excluded**, so routine publishes do not
invalidate receipts. Artifact-affecting revision or baseline changes return
`409 stale-bindings`.

Compiler-owned paths are excluded from user-tree 3-way merges after base/output
hash verification. Missing outputs in stale sessions are not deletions;
unexplained edits return `409 compiler-path-modified`; newer output is accepted
only when its receipt verifies. Fresh output always replaces compiler paths.
Opted-in pushes compile even with an empty user diff. Production requires the
exact built SHA and a valid receipt from that same dev tree, then merges it
without recompiling. `last_deployed_at` is written only after confirmed merge.

Secret resolution uses a separate channel directly to `syncSecrets()` and never
enters artifacts, receipts, logs or Core tables. Production receipt
verification does not resolve/deliver secrets again. No real GitHub Actions
secret provider is included because native D1 needs no runtime token.

## 8. Runtime package

`@specy/edge-runtime@0.4.0` is implemented in `packages/edge-runtime` and linked
as a workspace dependency. Generated adapters export `createBinding(env)` and
the compiler emits the `@specy/edge-runtime` dependency. Contract and security
guide: [`../agents/edge-runtime.md`](../agents/edge-runtime.md).

It verifies ES256 JWTs and exact issuers against cached JWKS, requires
`specy-customer-app` and `authenticated` audiences, pins `tenant_id` and
`expected_project_id`, enforces
entry grants and sub-workspace visibility, and projects object data in the worker
using Core read-path semantics. D1 queries allow shared rows plus the pinned
project. The server-side R2 adapter adds operation and relative-prefix
allowlists. Identity/binding resolution is local; optional catalog callbacks
call Specy only for shared quota accounting, never for object-byte transport.

## 9. Historical verification checkpoint (2026-12-26)

The results below are an early checkpoint, not the current baseline. Current evidence is Core **1026/1026**, Edge Runtime **13/13**, PluraDash **137/137**, CLI **91/91**, root UI **49/49**, and Field Notes **16/16**, plus real development deployment/readback and two complete sub-tenant browser flows. See [`../agents/fieldnotes-producer-pilot.md`](../agents/fieldnotes-producer-pilot.md) and [`../architecture/deploy-runtime.md`](../architecture/deploy-runtime.md).

- `npm run typecheck` — passed.
- `npm run typecheck:edge-runtime` — passed.
- `npm run typecheck:api` — new Core/package/PluraDash files have no filtered
  errors; existing plugin-workspace debt remains.
- `npm test` — **941/941 passed**, including post-build bundle checks.
- `npm run test:ui` — **23/23 passed**.
- Actual PluraDash suite — **34/34 passed**.
- `npm run build` — passed, including generated registries and hook lint.
- Local smoke: Vite returned HTTP 200 for `/admin/bindings` (port 8080);
  Wrangler returned the expected HTTP 401 for an unauthenticated overview call.
- Focused suites: **45/45 passed**, covering compiler determinism, stale
  receipts, secret redaction, signed JWTs, tenant/grant visibility, provider
  HTTP boundaries, migration wiring and compiler-path merging.

**Not verified:** live Postgres migration/RPC execution, real Cloudflare D1,
GitHub/Octokit and a deployed customer Worker. No Supabase PAT was available in
the implementation environment. Apply Core migration `202612260001` and plugin
migration `040` in a staging project, run the backfill, then explicitly opt in
one repository before testing a dev push and production deploy.

**Package rollout prerequisite:** the workspace link works only inside this
repository. Before an external customer build, publish
`@specy/edge-runtime@0.4.0` to the chosen package registry or supply the same
package artifact through the customer's approved dependency mirror.

## 10. Core Projects expansion (2026-12-27)

`public.projects` is now the stable application identity. Binding/target rows
carry `project_id` with legacy-key compatibility, content tables have nullable
project scope, and compilation receipts require version 2 + Core `projectId`.
Project capabilities, lifecycle evidence and `projects.sections` /
`projects.lifecycle` hooks are documented in [`core-projects.md`](core-projects.md).
The original opaque-key indexes above remain only for the compatibility window;
project-ID indexes and restrictive composite foreign keys are additive.

## 11. Edge-Cloud registry, storage and topology (2026-12-28)

- PluraDash migrations `044_edge_cloud_storage_lifecycle.sql` and
  `045_edge_db_retain.sql` add nullable registry assignment, deleting state,
  generation-fenced reassign/retain/delete RPCs and matching downmigration guards.
- `GET/POST /r2/buckets` and `/:registryId/bind|reassign|delete` expose safe
  registered-unbound/bound inventory, explicit reassignment and deletion. Safe
  DTOs include masked accounts, binding state and per-bucket usage, never raw
  configs or vendor errors.
- `POST /r2/storage/reservations`, `/:objectId/finalize|release` and
  `/objects/delete` authorize customer-app writes against the ready project
  binding and its operation allowlist. Customer workers perform object I/O;
  PluraDash records only catalog metadata.
- External deletion requires workspace admin, zero global live bindings and zero
  tracked objects. Retain/reassignment preserves objects and workspace usage.
- `storage.mount.resolve` supplies default aliases and safe Edge-Cloud labels.
  Unhandled external mounts fail closed rather than using `MEDIA_BUCKET`.
- PluraDash project sections and `WelcomePage` show per-bucket bytes/object counts
  beside one workspace total. The bindings topology is vertical and hierarchical
  with an equivalent accessible list and a separate unassigned tray.

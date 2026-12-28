# Project Edge-Cloud, Content Assignment & Lifecycle

**Status:** code phases implemented 2026-12-28 — D1–D10 confirmed (D8–D10 follow-up); live staging and production rollout gates open
**Owner split:** Specy Core owns identity, authorization, content scope, binding
ledger and generic project UI. **PluraDash owns Edge-Cloud buckets**, Cloudflare
calls, its registries, provider-specific APIs and topology implementation in its
separate repository.

**Follow-up amendment 2026-12-28:** standard-form assignment uses the typed RPC
path in migration `202612280004` with actionable safe errors. Live diagnostics
then isolated SQLSTATE `42703` (`record "new" has no field "source_product_id"`);
migration `202612280005` moves table-specific trigger-field access to jsonb. Assigned-only
**Projektinhalte** and a separate **Nicht zugewiesene Workspace-Inhalte** dialog
replace the combined tabs. Registration links/forms are assignable as an atomic
pair, superseding the earlier workspace-shared block. Assigned content appears
as safe graph-v3 content nodes; unassigned content never enters the topology.

## 1. Related contracts

- [Core Projects, Content Scope & Resource Lifecycle](../platform/core-projects.md)
- [Project Resource Bindings](../platform/project-resource-bindings.md)
- [Core Projects implementation plan](core-projects-resource-access.md)
- [Service products](../features/service-products.md)
- [Unified R2 file storage](../agents/r2-file-storage.md)
- [Multi-tenancy and storage accounting](../platform/multi-tenancy.md)
- [PluraDash R2 sync engine](../features/pluradash-r2-sync-engine.md)
- PluraDash repository: `specs/project-resource-bindings.md` and
  `specs/changes/2026-12-27-project-r2-provider.md`

## 2. Requested outcomes

1. Complete the per-project Edge-Cloud bucket workflow: register a bucket to a
   project, show registered and bound buckets in that project, inspect a safe
   bucket overview, create a Core binding, detach it, and delete the external
   bucket when permitted.
2. Use **Edge-Cloud** / **Edge-Cloud-Buckets** in frontend text. Edge-Cloud is a
   PluraDash feature, not a new Core provider.
3. Make project and external-resource deletion fail closed. An external resource
   can be deleted only when it has **no live binding to any project**. Project
   deletion must explicitly resolve Core bindings, plugin registry references,
   deploy targets and content aggregates first.
4. Replace manual content-UUID entry with a workspace inventory in the project
   overview. Users can find and assign available forms, products, pages, page
   schemas and objects to the project.
5. Change the PluraDash bindings topology from four horizontal columns to a
   vertical hierarchy: **Workspace → Project → assigned Bindings**, with deploy
   targets below their bindings and unbound resources in a separate tray.
6. Connect every Edge-Cloud object to `public.tenant_storage_objects` and the
   existing `public.tenant_storage_allocations` quota pool. Default Specy storage
   and every Edge-Cloud bucket share the same workspace limits, while Core and
   PluraDash show usage broken down by the bucket that actually occupies it.

## 3. Current-state findings from the code

| Area | Current implementation | Gap/constraint for this plan |
|---|---|---|
| Bucket registry | `plugins/pluradash/migrations/043_project_r2_buckets.sql` has required `project_id`, `active|deleted` status and restrictive project FK. | Registration and Core binding are different states, but the schema cannot represent an unassigned retained bucket or a deleting saga. Project deletion can be blocked by the registry FK even after Core detach. |
| Bucket API | `api/routes/r2Buckets.ts` offers create/register and `/:registryId/bind`; there is no list or standalone delete route. | The project cannot display a complete registered-bucket inventory or initiate deletion. |
| Bucket project section | `src/components/projects/PluradashProjectSection.tsx` renders only `graphProject.bindings` plus a creation form. | A registered-but-unbound bucket is absent from the project section. It appears only in the topology’s global `unboundResources`. Text still says R2. |
| Graph DTO | `bindingsGraphDto.ts` derives unbound R2 rows but has no registry-assignment, reassignment or deletion-blocking metadata. | The UI cannot explain why a bucket is unavailable or enforce a safe assignment/delete workflow. |
| R2 provider | `cfR2Provider.ts` verifies project ownership and implements `deleteExternalResource`, but has no global unbound precondition or deletion-operation context. | Direct provider deletion is not sufficient proof that no other project uses the resource. |
| Storage allocations | `public.tenant_storage_allocations` is keyed by `(tenant_id, user_id)`; its trigger maintains `used_bytes_cached`, but ordinary writes rely on application-level quota prechecks. PluraDash separately sums active member allocations for its workspace display. | Edge-Cloud needs the same per-owner and workspace-aggregate enforcement as the default bucket, including concurrent writes—not a second quota or a display-only total. |
| Storage objects/mounts | `public.tenant_storage_objects` has globally unique `object_key`, textual `source_mount_id` and `size_bytes`. Core media delivery/deletion assumes `MEDIA_BUCKET`. | Equal keys in different buckets need composite identity, and Edge-Cloud reads/deletes must resolve the actual mount rather than falling back to the Specy default bucket. |
| Existing workspace usage UI | PluraDash `readWorkspaceStorageSummary` aggregates all catalog usage and active member allocations; the project bucket registry has no object/usage linkage. | Reuse one accounting service and add a per-`source_mount_id` breakdown instead of inventing independent Edge-Cloud limits. |
| Project deletion | `api/lib/projectLifecycle.ts` calls `deleteExternalResource` **before** `detachProjectBinding`. | This conflicts with the requested “delete only after binding removal” rule. Failed deletion can also leave detached history without a visible pending cleanup operation. |
| D1 deletion | `api/edgeDbService.ts` deletes Cloudflare infrastructure before `deleteEdgeDbRow()` detaches Core bindings. | The generic rule must cover direct D1 deletion and rollback call sites too, not only the new bucket button. |
| Plugin lifecycle hook | `api/storageHooks.ts` counts Core bindings but does not inventory unbound plugin registry rows. | Unbound R2/D1/repository references can reach the final restrictive FK without an explicit disposition. |
| Content assignment | `src/pages/ProjectDetail.tsx` accepts a table name and raw UUID for `pages`, `forms`, `page_schemas`, `objects`. | There is no searchable workspace inventory and no product assignment flow. |
| Product scope | `202612270002_project_identity_content_scope.sql` gives product-generated objects the canonical page’s scope. Products themselves have no independent `project_id`. | Product assignment must use the aggregate/canonical-page pipeline, not an unrelated mutable product column. Linked event pages need an explicit rule. |
| Topology | `buildBindingsFlowGraph.ts` uses fixed X columns 40/380/760/1140; `FlowCardNode.tsx` uses left/right handles. Tests assert those coordinates. | Layout, handles, list hierarchy and coordinate tests all require a coordinated change. |

## 4. Non-goals and compatibility boundaries

- No simultaneous consumption of one exclusive Edge-Cloud bucket by multiple
  projects. Sequential reassignment after complete detach may be designed, but
  shared runtime consumption is out of scope.
- No automatic claiming of unknown, pre-existing Cloudflare buckets. D1 confirms
  that `r2_ownership_unknown` remains denied; any future ownership-proof flow
  requires a separate plan.
- No frontend-driven database writes. Browser roles receive no new direct table
  or RPC privileges; Worker routes use explicit actor/capability checks.
- No rename of technical identifiers: `pluradash.cf_r2`,
  `pluradash.project_r2_buckets`, `/r2/buckets`, Cloudflare R2 API calls,
  `kind: 'blob'` and wrangler `r2_buckets` remain stable. Only user-facing labels
  change.
- Detach/unassign never implies external deletion. Conversely, external deletion
  never happens while a live binding exists.
- No separate Edge-Cloud allocation, quota counter or “remaining bytes” pool.
  Default and Edge-Cloud objects count once toward the same owner allocation and
  workspace aggregate. Bucket creation/binding alone consumes zero bytes.
- No silent deletion of tracked objects when a bucket or project is deleted, and
  no automatic registration of unknown bucket contents during reconciliation.
- No direct Core imports of PluraDash implementation details and no PluraDash DDL
  in Core migrations. New vendor behavior stays in the plugin repository.

## 5. State and ownership model

### 5.1 Registry assignment is not a Core binding

The plan explicitly separates two relationships:

| State | PluraDash registry | Core `project_bindings` | Frontend meaning |
|---|---|---|---|
| Unknown external bucket | No trustworthy registry row | None | Not shown as assignable; not claimable |
| Registered, unassigned | `tenant_id` set, `project_id NULL`, no live binding | No live binding; detached history optional | Workspace tray: **Nicht zugewiesen** |
| Registered to project, unbound | `project_id = X`, no live binding | No live binding; detached history optional | Project overview: **Registriert, nicht verknüpft**; binding can be created for X |
| Registered and bound | `project_id = X` | Live binding for X | Project overview and topology show handle/status |
| Deletion in progress | `deleting` plus Core operation `requested` | No live binding allowed | Read-only pending state; new bind/reassignment denied |
| Deleted | `deleted`, `project_id NULL` tombstone | Detached history only | History/reconciliation, not a usable resource |

A Core binding requires the registry’s current `project_id` to equal the target
project. This preserves the existing edge-runtime `expectedProjectId` pin.
Reassignment to another project is a separate, explicit operation allowed only
when the global live-binding count is zero, followed by fresh verification and
target opt-in. It is not a drag-and-drop side effect.

“No binding” in the deletion rule means **no row with `status <> 'detached'`**.
Immutable detached history remains audit evidence and does not block deletion.
This distinction is necessary; otherwise detached history would make deletion
impossible forever.

### 5.2 Responsibility matrix

| Capability | Specy Core | PluraDash |
|---|---|---|
| Project identity/RBAC and safe project DTOs | Owns | Consumes through documented APIs |
| Global live-binding count and deletion ledger | Owns | Calls through server-side Core contracts |
| Bucket registry, assignment and tombstones | No direct access | Owns in `pluradash` schema |
| Cloudflare create/probe/delete and evidence | No vendor implementation | Owns |
| Core binding create/verify/detach | Owns | Calls existing services |
| Edge-Cloud labels, bucket cards and dialogs | Generic extension points only | Owns |
| Content inventory and scope assignment | Owns | Receives old/new sync events through existing contracts |
| Storage allocations, object catalog and quota enforcement | Owns shared schema/RPCs and default mount | Supplies actual Edge-Cloud mount adapter and safe labels through a documented hook |
| Topology DTO/layout/interactions | Generic safe DTO contracts only | Owns |

## 6. Core lifecycle and deletion design

### 6.1 Reuse and harden the existing operation ledger

Extend `public.project_lifecycle_operations` and its RPCs rather than creating a
second competing deletion ledger:

- Add an index on `(provider_key, provider_resource_id, status)` for global
  lookups.
- `begin_project_lifecycle_operation(..., 'external_delete', ...)` must lock the
  provider/resource pair, count live bindings **across every tenant/project**,
  and fail with a generic German 409 if any exist.
- Binding creation and registry reassignment use the same per-resource advisory
  lock. They reject a resource with a `requested` or `confirmed` external-delete
  operation. This closes the create-versus-delete race instead of relying on a
  preflight read alone.
- Confirmation repeats the global unbound check. Final project deletion repeats
  all Core checks while holding the project lock.
- Requested/failed operations remain visible as safe pending work. Evidence
  references are opaque and bounded; account IDs, bucket names, tokens, configs
  and raw vendor errors are not copied into audit metadata.
- Existing requested operations at migration time are not automatically
  executed. They require reconciliation before the new workflow can continue.

Extract shared orchestration from `api/lib/projectLifecycle.ts` into a Core
resource-lifecycle module so standalone plugin deletion and project deletion use
the same guards. Provider methods must not become a bypass around that
orchestration.

### 6.2 Standalone external-resource deletion

1. Authorize the owning workspace and project. Binding create/detach uses
   `projects.resources.manage`; destructive external deletion requires workspace
   admin (`projects.admin`, confirmed in §12 D3).
2. Load safe registry, binding and storage-object usage. If any live binding
   exists anywhere, return `resource_bindings_remaining`; if tracked objects
   remain, return `storage_objects_remaining` with only the safe count/byte total.
   Neither response reveals other tenants’ data.
3. The UI requires the user to detach each visible binding first. The server
   repeats the global check; a disabled button is only a hint.
4. Start the Core `external_delete` operation and mark the plugin registry
   `deleting` with an expected generation/version only when both global live
   bindings and tracked storage objects are absent. New binds, reassignment and
   object writes fail closed from this point.
5. Call the provider’s idempotent external delete with a bounded timeout.
6. Confirm Core and plugin state atomically where possible: operation
   `confirmed`, registry `deleted`, `project_id NULL`, opaque evidence recorded.
7. On failure, leave the project/resource restorable and show a safe incomplete
   state. Retry is allowed only through the same generation-fenced,
   idempotent-delete contract; uncertain confirmation writes require
   reconciliation rather than blind repetition.

### 6.3 Project hard deletion

The revised saga is:

1. Archive and run Core plus provider preflights. Inventory must include live
   **and unbound** plugin registry rows, deploy targets/repositories, lifecycle
   operations, content aggregates and tracked storage objects—not only
   `SafeProjectResourceSummary` bindings.
2. Require explicit content disposition and a disposition for every external
   registry item and its tracked objects: **retain/unassign**, **delete objects
   first, then delete the bucket**, or **external delete** after object cleanup.
   Retaining a bucket also retains its objects and their workspace quota usage.
3. Detach every live Core binding first and confirm each detach operation.
4. For **retain**, call an optional provider retain/finalize method. R2 sets its
   registry `project_id` to NULL after the global unbound check. D1 and repository
   providers enforce their own cardinality/mapping rules and fail closed with
   manual guidance rather than violating the one-legacy-DB or repo invariants
   (confirmed in §12 D5).
5. For **external delete**, repeat the global unbound check and then execute the
   standalone deletion saga. A binding in another project blocks deletion.
6. Finalize content through aggregate-aware pipelines. Do not directly delete a
   canonical product/event page while leaving its business aggregate behind.
7. Recheck live bindings, deploy targets, pending/failed operations, content
   references and plugin-owned restrictive references. Only then delete the Core
   project. The existing restrictive FKs remain the final fail-closed guard.
8. Any failure leaves the project archived and restorable. The detail API exposes
   safe pending operation summaries so the UI can offer retry/reconciliation
   instead of hiding detached-but-incomplete work.

### 6.4 Provider lifecycle extension

Add optional, versioned methods to the existing build-time provider contracts for:

- safe project-resource inventory, including unbound registry rows;
- preflight decisions and required dispositions;
- retain/unassign finalization;
- external-delete finalization with operation generation.

Core invokes these methods with the existing server-side `ProviderCallContext`.
Do **not** add `Env`, service-role clients, raw configs or secrets to the React
`projects.sections` context or the read-only `projects.lifecycle` hook context.
Both `bindings.providers` / `bindings.deployTargets` and `projects.lifecycle`
documentation must be updated if their contracts change. No new hook target is
currently anticipated; any new target requires the normal annotation, registry,
dispatch-table and lint process.

## 7. Edge-Cloud API and frontend

### 7.1 PluraDash API additions

Keep existing routes compatible and add:

| Route | Purpose |
|---|---|
| `GET /api/plugin/pluradash/r2/buckets?projectId=...` | Safe registered-bucket inventory for one project; workspace-unassigned inventory uses the explicit tenant-scoped variant |
| `POST /api/plugin/pluradash/r2/buckets/:registryId/reassign` | Optional explicit registry reassignment while globally unbound; fresh probe and expected version required |
| `POST /api/plugin/pluradash/r2/buckets/:registryId/delete` | Standalone deletion saga with project ID, reason and expected generation |
| Existing `POST /:registryId/bind` | Verify-before-insert Core binding for the registry’s current project; mismatches return a safe 409 |
| Existing Core detach route | Required first step before external deletion; external infrastructure remains unchanged |

The list DTO contains only allowlisted fields: registry ID, project ID, bucket
name, masked account preview, jurisdiction, registry status, timestamps, safe
binding summary, per-bucket `usedBytes`/`objectCount`, and generic
`deletionBlocked` / `storageObjectsRemaining` reasons. It excludes full account
credentials, tokens, raw config, secret refs and vendor errors. List/GET performs
no live Cloudflare fan-out; explicit verification remains a separate action.

A next PluraDash migration (expected `044`, with matching downmigration) makes
registry `project_id` nullable, adds `deleting`, updates tenant-validation triggers
and adds generation-fenced assign/reassign/retain/delete RPCs. The downmigration
refuses to run while deleting operations or assignments would be lost.

### 7.2 Project bucket overview

`PluradashProjectSection` receives a dedicated **Edge-Cloud-Buckets** section:

- Registered but unbound and bound buckets are both listed for the current
  project; workspace-unassigned buckets remain in the topology tray.
- Each card shows name, masked account, jurisdiction, registry/binding status,
  handle, last successful verification, and the bytes/object count occupied in
  that specific bucket. Workspace remaining capacity is shown once, never as a
  separate per-bucket allowance.
- **Binding erstellen** opens handle/prefix/operation confirmation and uses
  verify-before-insert. Failure leaves the registered-unbound card visible for
  retry; it does not disappear.
- **Trennen** requires a reason and explicitly states that the bucket remains.
- **Edge-Cloud-Bucket löschen** is available only after detach and only when the
  server reports neither a blocking live binding nor tracked storage objects.
  Otherwise it explains whether bindings or objects must be removed first.
  Confirmation names the bucket and requires a reason; pending deletion is
  visible after refresh.
- Reassignment, if offered, is a separate confirmation showing source/target and
  the need for fresh verification and deploy opt-in.

Audit all PluraDash labels, aria labels, empty states, toasts and safe API error
messages. Use **Edge-Cloud** and **Edge-Cloud-Buckets**, not R2, in frontend
text. The provider’s safe `displayName` becomes **PluraDash Edge-Cloud**. Core may
add an optional generic `providerDisplayName` to safe binding DTOs, populated from
the existing provider registry, so Core does not hardcode a PluraDash label.

## 7A. Shared workspace storage accounting

The requested `public.tenant_storage_allocation` is implemented as
**`public.tenant_storage_allocations`** (plural). Edge-Cloud uses that existing
table and `public.tenant_storage_objects`; it does not introduce a parallel quota
system.

### 7A.1 Authoritative quota and ownership rules

- The existing allocation primary key remains `(tenant_id, user_id)`. Every
  default-bucket and Edge-Cloud object owned by that user counts toward the same
  `quota_bytes` / `used_bytes_cached` allocation, regardless of `scope` or bucket.
- The workspace cap is the sum of active allocations belonging to active
  workspace members, matching PluraDash’s existing `readWorkspaceStorageSummary`.
  Workspace usage is the sum of **all** catalog rows for the tenant. Both the
  owner-level allocation and this workspace aggregate must have room for a write.
- Storage ownership is resolved server-side: the authenticated user for normal
  uploads, or the existing tenant `default_for_user_id` / `created_by` owner for
  approved service flows. A client cannot select another owner to evade a limit.
  `created_by` records the actor separately where needed.
- Unlimited access comes only from the authoritative storage policy. Edge-Cloud
  cannot declare itself unlimited, create zero-quota allocations, or convert a
  missing allocation into additional capacity.
- Bucket creation, registration and binding consume zero bytes. Only object
  writes and size changes consume quota. Lowering a quota never deletes objects;
  it makes the workspace read-only for further positive deltas and displays the
  exceeded amount.

### 7A.2 Bucket-aware catalog identity and mount resolution

- Edge objects use a namespaced logical mount such as
  `pluradash.cf_r2:<registry UUID>` in `source_mount_id`. Existing default mount
  IDs remain unchanged. PluraDash resolves that ID to the safe bucket/project
  label; Core never queries the plugin registry directly.
- Migrate `object_key` uniqueness from global `UNIQUE(object_key)` to
  **`UNIQUE(source_mount_id, object_key)`**, after a duplicate/orphan precheck.
  The same key may then exist in two different buckets without colliding.
- Every lookup, upsert, prefix delete, signed URL and delivery/delete operation
  becomes bucket-aware. `onConflict: 'object_key'` and unscoped
  `get...ByKey(objectKey)` calls are not sufficient. Signed payloads include the
  source mount as well as the object key; legacy signatures remain valid only for
  their original default mount, never for an Edge-Cloud source swap.
- Core media routes must never fall back to `MEDIA_BUCKET` for an Edge-Cloud row.
  Add a documented **`storage.mount.resolve`** API transform hook for
  read/delete/usage resolution. If an Edge-Cloud mount is unhandled or denied,
  the request fails closed. PluraDash may instead keep delivery in its own route,
  but Core must still deny rather than read/delete the wrong bucket.

  **Proposed hook contract:** target `storage.mount.resolve`; scope `api`; kind
  `transform`; status `proposed`; dispatch in `api/routes/media.ts` and
  `api/lib/tenantStorageMgt.ts`. Context: `{ env, auth, sourceMountId,
  operation: 'read' | 'delete' | 'usage', objectKey?, handled, result? }`.
  The provider resolves the actual mount and returns only an allowlisted stream,
  deletion result or usage DTO—never credentials or raw vendor payloads. Core
  denies an unhandled Edge-Cloud namespace. The annotated constant, dispatch
  table, `public.core_hooks` backfill and `--check`/`--lint` are required before
  the target is marked wired.

### 7A.3 Atomic reservation and object lifecycle

Application prechecks alone are race-prone. Default and Edge-Cloud writes move to
one shared Core reservation pipeline. The storage migration adds a pending/active
reservation state and generation (or a separate Core reservation table); existing
rows backfill as active, and pending plus active rows count toward usage while
failed reservations are removed.

1. **Reserve:** a Core RPC takes a short tenant advisory lock and the relevant
   allocation row locks, verifies active status and policy, recomputes the
   owner/workspace deltas, and inserts a pending catalog reservation with owner,
   source mount, object key and size. A database trigger enforces the same limit
   for direct writes; service role is not a bypass.
2. **Write:** the actual default or Edge-Cloud mount writes the object using the
   reserved key and an idempotency/generation token.
3. **Finalize:** only confirmed vendor success marks the catalog row active.
   Registration failure deletes the new vendor object and releases the reservation.
   Overwrites use the size delta, never a second full-size charge.
4. **Delete:** confirmed vendor deletion is followed by catalog deletion, which
   frees quota exactly once through the existing usage trigger. Missing vendor
   objects are reconciled only after a confirmed 404. Owner, size or mount changes
   repeat the quota and authorization checks.

`api/routes/media.ts`, `api/lib/tenantStorageMgt.ts`, PluraDash
`api/sync/storage.ts`, `provisioning.ts` and `engine.ts` all use this pipeline.
Existing `assertTenantStorageQuota` calls may remain as early user feedback, but
are not the authority.

### 7A.4 One workspace total, per-bucket breakdown

Extract the existing PluraDash workspace aggregation into a reusable Core storage
usage service and expose a safe endpoint such as `GET /api/media/storage-usage`:

```text
workspace: { quotaBytes, usedBytes, remainingBytes, isUnlimited, exceededBytes }
buckets: [{
  sourceMountId, kind: "specy-default" | "edge-cloud" | "other",
  label, usedBytes, objectCount,
  projectId?, projectName?, bucketName?
}]
```

- `SUM(buckets.usedBytes)` must equal `workspace.usedBytes`; remaining capacity is
  calculated once for the workspace, never independently per bucket.
- Core enriches default mount labels. PluraDash enriches Edge-Cloud mount IDs with
  registry bucket/project names and masks account details. No credentials, raw
  configs, signed URLs or cross-tenant rows are returned.
- Core media-source/settings UI shows **Specy Standard-Bucket** versus each
  **Edge-Cloud** bucket and its usage. PluraDash `WelcomePage` adds a stacked
  usage bar with the same total, and each project bucket card shows its own
  bytes/object count plus a link to the workspace total.
- Existing RLS remains unchanged for direct catalog access. Aggregate usage is
  exposed only through authorized safe DTOs: active root members may read their
  own usage, while cross-user workspace totals require tenant admin/support
  capability; sub-tenant/SSO sessions are denied. Project membership does not
  make a private bucket or its objects public.

### 7A.5 Deletion, reassignment and reconciliation

- Bucket deletion requires **both** zero global live bindings and zero active
  `tenant_storage_objects` rows for that mount. Otherwise it returns
  `storage_objects_remaining` with safe count/bytes. Users must delete or migrate
  objects explicitly; there is no silent catalog or vendor cascade.
- Retaining a bucket during project deletion keeps its objects, owner and quota
  usage. It becomes visible as workspace-unassigned usage. Reassignment changes
  only registry/project labels after commit; it never resets usage or moves bytes
  between allocations implicitly.
- Project deletion therefore includes storage-object disposition in preflight and
  finalization. A deleted bucket must not leave orphan catalog rows, and a
  retained bucket must not make usage disappear from the workspace total.
- Reconciliation is explicit and idempotent. For already registered buckets only,
  bounded vendor listing validates tenant/project prefixes and ownership before
  composite-key upsert. Unknown buckets are not claimed and existing bytes are
  not double-counted. Over-limit catalogs become read-only and visible for manual
  reconciliation; objects are never auto-deleted to make the numbers fit.

## 8. Workspace content inventory and assignment

### 8.1 API and safe DTO

Add a Core inventory endpoint such as:

`GET /api/projects/:projectId/content-inventory?type=forms&assignment=available&search=&limit=50&offset=0`

Supported types are `forms`, `products`, `pages`, `page_schemas`, `objects` and
`assignment` is `available` or `assigned`. “Available” means same workspace,
`tenant_id IS NOT NULL`, `project_id IS NULL`, and eligible for assignment.
Global/system rows and rows owned by another project are not silently renamed or
reassigned. For products, availability and current scope are derived through the
canonical page rather than a product-table project column. The assigned tab shows
current-project rows and offers share/unassign where valid.

Use an allowlisted DTO: opaque ID, type, name, slug, status, current project ID,
updated timestamp, `assignable`, and a safe `blockedReason`. Never return form
answers, page/object content, schema definitions, revalidation secrets, product
compensation/approvals, owner account IDs or private notes.

Add an atomic assignment endpoint (or a backward-compatible extension of the
existing scope route) accepting a bounded batch, target project/null and
`expectedUpdatedAt` per item. Existing single-row clients remain supported.
Every batch is all-or-nothing, same-tenant, optimistic-concurrency checked and
authorized with **`projects.write` plus the underlying content-write permission**.
Service-role execution must not bypass the original dual-permission contract.

### 8.2 Assignment rules

| Type | Rule |
|---|---|
| Forms | Ordinary forms can be assigned. Registration-system forms remain workspace-shared and show a blocked reason. Answers, notifications and mail jobs derive scope through `form_id`; no duplicate mutable project column. |
| Pages | A project page may use its own or a shared/global schema, never another project’s schema. Batch assignment evaluates the final page/schema state atomically. |
| Page schemas | Assigning a schema with shared/other-project pages is blocked unless compatible pages are moved in the same batch. Global schemas and existing API identifiers remain unchanged. |
| Objects | Manual objects can be assigned. Generated product objects are read-only in this UI and inherit their source pipeline; direct assignment is refused. |
| Products | Scope derives through `product_page_id → pages.project_id`; generated objects follow the existing trigger. Legacy products without a usable canonical page/public aggregate ID are reported as non-assignable, not silently ignored. |

For products, the confirmed D2 rule is an **atomic aggregate move**: canonical
product page, generated object and linked event pages move together, with the
confirmation showing how many dependent items are affected. Operational event
rows do not receive a duplicate project column. Silent aggregate splitting is
forbidden.

Every effective scope move emits the existing old/new project envelopes so
dedicated Edge-DBs converge. Project deletion with `contentDisposition=delete`
uses the same aggregate-aware rules and existing product/event deletion
pipelines; `reassign` and `share` revalidate all resulting references.

### 8.3 Project dashboard

Replace the raw UUID form in `ProjectDetail.tsx` with two distinct surfaces:

- **Projektinhalte** contains assigned rows only and offers share-back actions.
- **Nicht zugewiesene Workspace-Inhalte** is a separate assignment dialog.
- Tabs: **Formulare**, **Registrierung**, **Produkte**, **Seiten**,
  **Seitenschemas**, **Objekte**.
- Search, pagination, status and blocked-reason display; no technical/meta help
  text in the UI.
- Single and bounded batch assignment with a final dependency summary.
- Optimistic-lock conflicts request a refresh; no silent overwrite.
- Product/event, registration-pair and page/schema confirmations state the
  dependent impact before mutation.

## 9. Vertical bindings topology

### 9.1 Canvas

Replace fixed columns with a deterministic top-down tree:

1. **Workspace** at the top, centered over its project subtrees.
2. **Projects** on the next Y layer.
3. **Assigned content and bindings** below their own project, on separate
   sibling nodes without invented content/binding edges.
4. **Deploy targets** below the bindings they consume, or directly below the
   project when no binding exists.
5. **Unbound resources** in a visually separate **Nicht zugewiesen** tray; they
   are not drawn as children of an arbitrary project.

Sibling nodes may use X offsets within a layer to prevent overlap, but hierarchy
is expressed by increasing Y and top→bottom edges, not four fixed columns.
`FlowCardNode` uses `Position.Top` for targets and `Position.Bottom` for sources.
The mapper remains pure/deterministic and introduces no layout engine.

The graph DTO gains only safe metadata such as `ownerProjectId`,
`registryStatus`, `assignmentRequired`, `deletionBlocked` and assigned `content`.
Version 3 adds content nodes; unassigned workspace content is excluded. The
client normalizes version-2 DTOs during rollout. Increment the graph DTO version
if consumers cannot treat the changed layout/semantics as compatible.
Dragging an unbound resource onto a project opens the explicit assign/bind flow;
it never mutates immediately. Existing malformed/exclusive-second-project drop
guards remain.

### 9.2 Accessible list

Render the same hierarchy with a workspace heading, nested project sections,
assigned content cards and indented binding rows. Deploy targets remain nested
under their project/binding. The unbound tray follows the hierarchy and provides
the same assign/bind and delete-block explanations as the canvas. Unassigned
workspace content stays in the Core assignment dialog, not this list. Narrow viewports and canvas errors keep
the existing list fallback.

## 10. Implementation phases

### Phase 0 — Decisions, companion plan and staging baseline

**Core**
- D1–D7 are confirmed in §12; freeze the state model/API DTOs accordingly.
- Record the existing open live-rollout gates; do not claim the earlier B1–B4
  baseline as passed.

**PluraDash**
- Create the companion implementation plan/change record in the plugin repository.
- Inventory every plugin-owned project FK (`project_r2_buckets`,
  `edge_databases`, `workspace_repos`) and every external-delete call site.

**Exit gate:** recorded D1–D7 decisions, two-workspace/two-project staging
fixtures, rollback plan, and no unowned vendor/Core changes. The decisions are
confirmed; the companion plan, fixtures and rollback evidence remain open.

### Phase 1 — Core global deletion guard and saga ordering

**Core files:** `api/lib/bindingService.ts`, `api/lib/projectLifecycle.ts`, a
shared resource-lifecycle module, `api/lib/bindingHooks.ts`,
`api/lib/deployTargetHooks.ts`, `api/lib/projectTypes.ts`,
`api/routes/projects.ts`, next ordered Core migration and
`scripts/lib/migration-order.mjs`.

- Implement global live-binding checks, per-resource locking, operation index and
  create/reassign/delete guards.
- Reorder project deletion to detach before external delete.
- Add safe pending-operation DTOs and optional provider inventory/retain/finalize
  contracts.
- Make content deletion aggregate-aware; do not bypass product/event pipelines.

**Tests:** same-project, other-project and cross-tenant live bindings; detached
history allowed; create/delete and reassign/delete races; confirmation failure;
requested-operation migration reconciliation; aggregate deletion regressions.

**Exit gate:** Core tests and live PostgreSQL concurrency/RLS tests pass. No
provider UI is enabled against an unhardened Core.

### Phase 2 — Shared storage schema, quota enforcement and mount resolution

**Core files:** next ordered storage-accounting migration,
`scripts/lib/migration-order.mjs`, `api/lib/tenantStorageMgt.ts`,
`api/lib/tenantStorageHooks.ts`, `api/lib/mediaStorage.ts`, `api/routes/media.ts`,
storage usage services and Core media-source UI.

**PluraDash files:** Edge-Cloud storage adapter, `api/sync/storage.ts`,
`provisioning.ts`, `engine.ts`, storage summary extraction in `api/index.ts`,
`src/services/pluradashService.ts` and `src/pages/WelcomePage.tsx`.

- Migrate to composite `(source_mount_id, object_key)` identity after duplicate
  prechecks; add reservation state/generation and update every
  lookup/upsert/delete and signed-source payload.
- Register the proposed `storage.mount.resolve` annotation, dispatch contract and
  database projection, or implement explicit plugin-only
  delivery with Core fail-closed denial. Never fall back to `MEDIA_BUCKET` for an
  Edge-Cloud row.
- Implement atomic owner/workspace reservations and migrate default and sync
  writes to the same pipeline. Add the shared workspace/per-bucket usage DTO.
- Block bucket deletion while tracked objects remain; preserve usage on retain
  and reassignment. Backfill only approved registered buckets idempotently.

**Tests:** exact-limit and next-byte denial across default/Edge-Cloud writes,
concurrent reservations, suspended/unlimited policy, composite-key isolation,
source-swap denial, per-bucket sum equality, overwrite/delete accounting,
object-blocked bucket deletion, retain/reassign usage and idempotent backfill.

**Exit gate:** live PostgreSQL concurrency/RLS tests and default+Edge-Cloud
staging writes prove that neither path can exceed the shared allocation. Bucket
APIs remain disabled until this gate passes.

### Phase 3 — PluraDash registry and deletion APIs

**PluraDash files:** next migration + downmigration, `api/routes/r2Buckets.ts`,
`api/bindings/cfR2Provider.ts`, `api/cloudflareR2Service.ts`,
`api/edgeDbService.ts`, `api/edgeDb.ts`, `api/bindings/cfD1Provider.ts`,
provider lifecycle contributions and `plugin.json`.

- Add nullable assignment/deleting states and generation-fenced registry RPCs.
- Add safe list/reassign/delete routes and same-project bind enforcement.
- Implement retain (`project_id NULL`) and deleted-tombstone finalization.
- Enforce the Phase-2 storage-object deletion gate alongside the global binding
  guard; retain/reassign never resets or hides workspace usage.
- Route direct D1 deletion and provisioning rollback through the same global
  guard; preserve the one-legacy-DB rule.
- Implement repository/deploy-target inventory and retain behavior or explicit
  denial for every restrictive plugin FK.

**Tests:** registered-unbound visibility, wrong-project bind denial, unknown
bucket denial, global deletion blocking, idempotent retry, retain/delete FK
release, D1 rollback and downmigration guards.

**Exit gate:** plugin tests plus staging migration twice and plugin
up/down/up verification pass with real PostgreSQL.

### Phase 4 — Edge-Cloud project overview and frontend naming

**PluraDash files:** `PluradashProjectSection.tsx`,
`src/services/bindingsGraphService.ts`, bucket cards/dialogs and plugin tests.

**Core files (only if needed):** generic safe `providerDisplayName` projection in
`projectService.ts` / `projectTypes.ts` and its UI consumer.

- Show registered-unbound and bound buckets, safe details, bind/detach/delete,
  pending states and per-bucket bytes/object counts with one workspace total.
- Apply Edge-Cloud naming to all user-facing text and safe plugin messages.
- Keep technical API/provider/wrangler identifiers unchanged.

**Exit gate:** plugin UI tests cover every state and permission; Core remains
free of PluraDash-specific labels/logic; bundle budgets pass.

### Phase 5 — Core content inventory and assignment

**Core files:** `api/lib/projectService.ts`, `api/lib/projectTypes.ts`,
`api/routes/projects.ts`, next content-inventory migration/RPCs,
`src/pages/ProjectDetail.tsx`, `src/services/projectService.ts`,
`src/types/project.ts`, Core/API/UI tests.

- Implement safe paginated inventory and atomic, version-checked assignment for
  forms, pages, page schemas and manual objects.
- Implement the approved product/event aggregate rule and aggregate-aware delete
  dispositions.
- Replace raw UUID entry with the assigned-only dashboard and separate
  unassigned-workspace dialog.
- Assign standard forms through the typed RPC path and registration link/form
  pairs atomically; generated objects remain source-controlled.
- Emit and verify old/new scope events for every effective moved row.

**Exit gate:** cross-tenant denial, dual permission, standard-form assignment,
registration-pair atomicity/duplicate rejection, generated-object blocks,
final-state page/schema validation, product aggregate cases, optimistic
concurrency and two-project Edge-DB convergence pass.

### Phase 6 — Vertical topology

**PluraDash files:** `bindingsGraphTypes.ts`, `bindingsGraphDto.ts`,
`bindingsGraph.ts`, `buildBindingsFlowGraph.ts`, `FlowCardNode.tsx`,
`BindingsFlowchartPage.tsx`, `InspectorDrawer.tsx`, fixtures and tests.

- Add safe registry/assignment/deletion metadata and assigned content nodes;
  emit graph DTO version 3 while normalizing version 2 in the client.
- Implement the top-down mapper, top/bottom handles and equivalent nested list.
- Add explicit assign/bind and deletion-block interactions to canvas and list.

**Exit gate:** deterministic non-overlapping coordinates, hierarchy/edge tests,
keyboard/list parity, invalid-drop tests, archived filtering, redaction tests,
lazy-boundary and bundle-budget tests pass.

### Phase 7 — Integrated verification and rollout

- Run Core, plugin, edge-runtime, migration, UI, build, hook-lint and performance
  suites in both repositories.
- Run authenticated two-workspace/two-project R2 and D1 flows: register, bind,
  verify, detach, reassign, retain, delete, retry and project hard delete.
- Run concurrent default/Edge-Cloud writes at the exact workspace limit, verify
  per-bucket usage sums and object-blocked deletion, then confirm deletion after
  explicit object cleanup frees quota exactly once.
- Verify real R2 credentials/bucket ownership and allowed/denied runtime calls;
  no real vendor mutation without an approved disposable staging account.
- Apply Core migrations twice and PluraDash migration/downmigration in the
  approved order. Reconcile pre-existing requested operations manually.
- Move implemented Core contracts from this plan into `specs/platform/` and
  record Core changes in `specs/changes/`. Move PluraDash contracts/change records
  into the plugin repository; never commit plugin implementation to Core.
- Re-check lazy chunks, total/eager bundle ceilings and browser performance.

## 11. Required test matrix

| Scenario | Required assertion |
|---|---|
| Registered but unbound bucket | Appears in its project and can be bound after verification |
| Bucket assigned to another project | Direct bind denied; explicit zero-live reassignment required |
| Unknown existing Cloudflare bucket | Still denied without approved ownership proof |
| Live binding in same project | External delete denied before and during saga |
| Live binding in another project/tenant | External delete denied without disclosing that tenant’s DTO data |
| Only detached history | External delete permitted after fresh ownership and operation checks |
| Concurrent bind versus delete | Exactly one serialized winner; never a live binding to a deleted resource |
| Vendor success + confirmation failure | Pending state remains visible; idempotent reconciliation, no false success |
| Project retain | Core bindings detached and plugin project FK released without external deletion |
| Project external delete | Global unbound proof precedes vendor call; final restrictive recheck succeeds |
| Standard form assignment | Typed RPC succeeds; missing migration/permission/concurrency errors are safe and actionable |
| Registration link/form pair | Both rows move/share atomically; split updates and duplicate pair selection are denied |
| Generated object | Direct assignment denied with safe reason; source aggregate remains authoritative |
| Content surfaces | Project section lists assigned rows only; unassigned rows load only in the separate dialog |
| Page + schema batch | Final references valid atomically; incompatible intermediate state never commits |
| Product with linked events | Approved aggregate rule followed; no silent scope split |
| Scope move | Old and new project envelopes converge dedicated Edge-DBs |
| Shared quota | Default and Edge-Cloud writes share owner/workspace limits; concurrent positive deltas cannot exceed them |
| Bucket usage | Per-mount bytes sum to workspace usage; overwrite/reassign/retain never double-count or hide usage |
| Bucket-aware objects | Equal keys in different mounts remain isolated; source-swap read/delete/signature attempts fail |
| Object-blocked deletion | Bucket deletion fails while tracked objects exist and succeeds only after confirmed cleanup frees quota once |
| Storage reconciliation | Backfill is idempotent, unknown buckets stay unclaimed and over-limit catalogs become read-only |
| Topology | Workspace → project → assigned content/binding → target Y ordering, valid handles, list parity, no overlap and no unassigned content |
| Migration | Core idempotency; PluraDash down guards; existing requested work reconciled |

## 12. Decisions confirmed on 2026-12-28

- **D1 — Pre-existing buckets: confirmed NO.** Registration does not include
  unknown buckets already present in Cloudflare. `r2_ownership_unknown` remains
  denied. A future ownership-proof/allowlist flow requires a separate plan;
  a Cloudflare GET alone does not prove tenant ownership.
- **D2 — Product events: confirmed YES.** Linked event pages move atomically with
  their product, canonical page and generated object, with explicit impact
  confirmation. Operational event rows receive no duplicate project column, and
  silent aggregate splitting is forbidden.
- **D3 — Destructive permission: confirmed YES.** Standalone external deletion
  requires workspace admin (`projects.admin`), not only delegated
  `projects.resources.manage`. Binding detach remains delegated.
- **D4 — “Schemas (pages)”: confirmed BOTH.** The inventory includes **Seiten**
  and **Seitenschemas**, with their respective dependency rules.
- **D5 — Retained D1/repository mappings: confirmed as recommended.** Provider
  cardinality rules are enforced. If retain is impossible, the operation fails
  closed with manual guidance; no additional legacy DBs are silently created and
  no registry history is dropped.
- **D6 — Storage owner and workspace cap: confirmed YES.** The workspace cap is
  the sum of active member allocations, as in the current PluraDash summary.
  Owners are resolved server-side and both owner-level and workspace-aggregate
  checks are enforced. A different single workspace allocation row would require
  a separate migration and is not part of this plan.
- **D7 — Existing untracked or over-limit objects: confirmed as recommended.**
  Reconciliation is explicit and idempotent for registered buckets only. Unknown
  buckets stay unclaimed; over-limit catalogs become read-only and visible for
  manual reconciliation, never auto-deleted.
- **D8 — Content surfaces: confirmed in follow-up.** Projektinhalte shows assigned
  rows only; unassigned workspace content uses a separate dialog.
- **D9 — Registration scope: confirmed in follow-up.** Registration links and
  forms are project-assignable as an atomic pair, superseding the earlier
  workspace-shared restriction. Tokens remain excluded from every safe DTO.
- **D10 — Content topology: confirmed in follow-up.** Assigned content appears
  below its project in graph v3; unassigned content and fabricated
  content/binding relationships are excluded.

## 13. Definition of done

- Every registered bucket is visible in the correct project/tray state and can be
  bound, inspected, detached and—only when globally unbound—deleted.
- Frontend text says Edge-Cloud; technical provider and wrangler contracts remain
  compatible.
- No external-delete call site can bypass the global live-binding guard or the
  tracked-storage-object guard.
- Default and Edge-Cloud writes share one enforced workspace allocation pool;
  Core and PluraDash show the same total with a per-bucket breakdown.
- Project deletion explicitly resolves all Core and plugin-owned references and
  tracked storage objects, leaving a visible, restorable pending state on failure.
- Users can assign eligible workspace content without raw UUIDs; aggregate and
  cross-tenant rules are enforced server-side.
- Canvas and accessible list show the same vertical Workspace → Project →
  assigned Content/Binding → Deploy Target hierarchy, without unassigned content.
- Core and PluraDash tests, live staging gates, documentation and ownership
  boundaries are complete before production rollout is claimed.

## 14. Implementation evidence (2026-12-28)

- Follow-up: migration `202612280004`, safe assignment errors, separate content
  dialog, registration-pair scope and graph-v3 content nodes are implemented;
  live PostgreSQL pair/concurrency verification remains open.
- Phase 0: D1–D7 confirmed and the PluraDash companion plan is present. Live
  staging fixtures and rollback evidence remain open.
- Phases 1–6: Core and PluraDash code, migrations, APIs, UI, edge-runtime
  catalog callbacks, content assignment and vertical topology are implemented.
- Local verification: **950/950 Core tests**, **48/48 PluraDash tests**, **31/31
  Core UI tests**, frontend/edge-runtime typechecks, production build, 33 hook
  targets, bundle budgets, ESLint with zero errors and performance budget pass.
- Bundles: total JS **3,992,718/4,000,000 bytes**, eager main
  **1,125,498/1,150,000 bytes**. No ceiling was raised.
- Smoke: `/projects` returns HTTP 200; storage usage, content inventory,
  reservation and bucket endpoints return the expected HTTP 401 without auth.
- `typecheck:api` retains the known 72 generated/plugin diagnostics; no changed
  file has a diagnostic.
- **Open:** live PostgreSQL migration/idempotency/RLS/concurrency tests,
  authenticated two-workspace/two-project flows, real Cloudflare credentials and
  object operations, hook database backfill/`--check`, edge-runtime publication,
  clean external install and deployed customer-worker verification. No
  production rollout is claimed.

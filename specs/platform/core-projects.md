# Core Projects, Content Scope & Resource Lifecycle

**Status:** implemented and exercised in development; production migration and external rollout gates remain open

**Plan:** [`../plans/plans-archive/core-projects-resource-access.md`](../plans/plans-archive/core-projects-resource-access.md)

## 1. Purpose and boundaries

`public.projects` is the stable Core application identity for content, resource
bindings and deploy targets. A project can exist without a repository and can
hold resources from multiple providers. A binding or deploy target belongs to
exactly one project; a project can have many of each.

Project scope is an organizational and synchronization boundary. It does **not**
replace workspace tenancy, root/sub-workspace membership, entry grants, object
read projection, publish tokens or public-delivery authorization. Existing
content remains workspace-shared unless it is explicitly assigned.

Provider implementations remain in their own repositories. This document defines
only Core-owned identity, authorization, API, lifecycle and hook contracts.

## 2. Data model

### 2.1 Projects and evidence

- `public.projects`: UUID identity, tenant, unique-per-tenant DNS slug and name,
  `active|archived` status, temporary `legacy_key`, creator and timestamps.
- `public.project_audit_log`: safe create/rename/scope/archive/restore/preflight/
  detach/external-cleanup/delete evidence. History survives project deletion.
  Recursive metadata-key screening rejects configs, secrets, tokens, baselines,
  credentials and private keys, including nested objects.
- `public.project_lifecycle_operations`: idempotent detach/external-delete
  ledger keyed by project, operation, provider and external resource ID.

Direct browser deletion is denied. Archive/restore requires a workspace admin;
delegated `projects.write` cannot change lifecycle status.

### 2.2 Expand/contract identity

`project_bindings`, `project_deploy_targets` and `project_binding_audit_log`
gained nullable `project_id` during expansion. Core backfills projects only from
Core-owned `(tenant_id, project_key)` pairs. Unmatched current binding/target
rows abort the migration. Composite tenant/project foreign keys use
`ON DELETE RESTRICT`.

Old `project_key` columns and indexes remain during compatibility. Write triggers
resolve either `projects.id::text` or `legacy_key` and keep both representations
synchronized. Project-ID-aware service RPCs are available for new writers.
Removal of legacy columns is a separately reviewed breaking change, not part of
this rollout.

Compiler receipts now use **version 2 / compilerVersion 2** and require a Core
`projectId`. Version-1 receipts fail closed instead of being reinterpreted.

### 2.3 Nullable content scope

`pages`, `forms`, `page_schemas`, `objects` and `tenant_registration_links`
have nullable `project_id`. A registration form remains a `forms` row and moves
atomically with its linked registration row:

| Tenant / project | Meaning |
|---|---|
| tenant set, project `NULL` | Workspace-shared content |
| tenant and project set | Content owned by that project in the same workspace |
| tenant `NULL`, project `NULL` | Existing global/system row, not workspace-shared |
| tenant `NULL`, project set | Invalid |

Composite foreign keys are restrictive. Triggers enforce tenant consistency,
page/schema reference compatibility, registration link/form pair consistency,
and `projects.write` in addition to the existing content-write permission
whenever scope is assigned or changed. Direct updates that would split a
registration pair are denied; the service-role batch RPC moves both rows in one
transaction. Existing cross-tenant or divergent pairs abort migration rather
than being silently accepted. System-projected objects inherit scope from their
source page and cannot be manually reorganized. Forms answers and notifications
derive scope through `form_id`; no mutable duplicate project column is added.
Registration lookup/acceptance remains token-authorized and does not use project
scope as a public-access credential. Migration `202612280005` reads
table-specific trigger fields (`type`, `source_product_id`, `schema_id`) through
`to_jsonb(NEW/OLD)`: direct record-field access is invalid when the shared trigger
runs on a table that does not contain that field, even behind a false
`TG_TABLE_NAME` branch (live SQLSTATE `42703`).

Existing slug, share-slug, public API identifier and routing uniqueness rules are
unchanged.

## 3. Workspace RBAC

The existing authority model is reused; there is no project membership or role
table. `has_tenant_permission()` requires an active **root** membership, exact
permission-tag matching and live support grants. `is_project_tenant_admin()`
uses `tenant_users.is_tenant_admin`, not the reserved role name.

| Capability | Purpose |
|---|---|
| `projects.read` | List/view safe project metadata and counts |
| `projects.write` | Create/rename projects and assign content scope |
| `projects.resources.read` | View sanitized bindings and deploy targets |
| `projects.resources.manage` | Create/verify/detach bindings and configure targets |
| `projects.deploy` | Compile/deploy an authorized active target |

Tenant admins implicitly hold all capabilities. Archive/restore/delete remains
admin-only. Global `admin` and `super-admin` roles grant no implicit workspace
access; support access stops on revocation or expiry. Sub-tenant/SSO sessions
receive no project administration access.

The same matrix guards project routes and the existing binding service. The
super-admin `/api/admin/bindings/*` cross-workspace surface remains separate.

## 3A. Project Control Center (implemented in dev 2026-12-30)

`migrations/202612300001_project_control_center.sql` adds the shared Control Center foundation without changing the default access behavior of existing projects.

### Access modes and grants

- `projects.access_mode` is `workspace` (default, backward compatible) or `restricted` (explicit opt-in).
- `public.project_access_grants` assigns `projects.read`, `projects.content.manage`, `projects.resources.manage`, and `projects.deploy` to a user or workspace role. Root workspace admins retain full access. Direct user grants still require an active root membership and live support grant.
- `has_project_permission()` evaluates the effective project capability. Restricted mode maps legacy `projects.write` to `projects.content.manage` and `projects.resources.read` to `projects.read`.
- The three-argument `get_core_project_capabilities(tenant, user, project)` returns effective capabilities and access mode, and rejects tenant/project mismatches. `list_accessible_project_ids()` filters project lists through the same check.
- Restricted projects without read access return 404; visible projects missing the requested operation return 403.

### Shared Console/CLI read model and administration

`GET /api/projects/:projectId/control-center` returns the shared DTO used by Console and CLI: project and effective capabilities, assigned schemas/collections/Objects, explicit workspace-shared references, resource bindings/deploy targets, integer versions, and active-target metadata. It never compiles.

Root workspace admins can manage access through:

- `PATCH /api/projects/:projectId/access-mode`
- `GET|PUT /api/projects/:projectId/access-grants`
- `DELETE /api/projects/:projectId/access-grants/:grantId`

Assigned content mutations check the row’s project. Workspace-shared rows retain workspace-level authorization and appear only as explicit read/reference entries in the Control Center DTO. PluraDash Edge-DB and R2 routes use the same `authorizeCoreProject` path; legacy workspace-database routes without a project ID remain supported.

### Workspace switching

- `GET /api/workspaces` lists active root memberships through the caller-scoped client and marks the token’s current tenant as `active`.
- Interactive switching keeps the existing membership-switch + OAuth refresh flow and must verify the new `tenant_id` before saving selection.
- `POST /api/tokens/session` accepts optional `{ "workspaceId": "<uuid>" }`. The PAT mint intent and verification enforce that workspace and its active membership. Existing PAT tenant/sub-tenant pins cannot be widened, and cached sessions are keyed per workspace.

### Schema export and integer concurrency

- `GET /api/schemas/:slug/repository-export` returns a safe pending+registered schema DTO with definition, attached specs, frontend targets, and revalidation metadata. Registration codes and revalidation secret values are excluded.
- `POST /api/schemas` requires `projectId` and `projects.content.manage`, reuses `createPendingSchema()`, then explicitly assigns the new schema to that project.
- Ordinary pages gain integer `content_version`; Objects reuse `objects.version`. Updates accept `expected_version` and return 409 on stale writes. Legacy callers may omit it during compatibility; repository sync must supply it.

### App-native repository sync and Console Control Center

- The custom `POST /api/projects/:projectId/repository-snapshots` route, `project_repository_snapshots` migration/table, direct `repository-snapshots/` prefix, and custom expiry worker were removed; no replacement migration was added. Console and CLI use project-filtered `GET /api/plugin/pluradash/apps` plus existing `/sync/pull`, `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/archive`, `/sync/save`, and `/sync/push`. Mapped Apps enforce read/contentManage/deploy through `authorizeCoreProject`; unassigned legacy Apps retain workspace RLS.
- The existing App storage path resolves the default Connection mount and uses its actual mount ID for reservations/catalog rows. Non-R2 defaults fail closed. Legacy `pluradash` identities are conditionally reconciled, duplicates fail closed, and reservation rollback/release plus existing staging expiry remain authoritative. Native manifest/file-set/Git-blob-hash/path/symlink/secret/environment-ID checks apply. Live collections and Objects require explicit opt-in. No compile receipt, root `specy.bindings.json`, or `.specy/generated/*` is produced.
- Project-assigned Object creation accepts and enforces `projectId`; revalidation tests require `contentManage`; shared-spec mutations check every enabled project attachment.
- ProjectDetail uses the Control Center DTO with legacy fallback and a lazy App-archive panel with explicit live-content opt-in. The Terser production build measures **3,976,420 bytes**, leaving **123,580 bytes** below the 4,100,000-byte owner ceiling; the operational total budget remains 4,096,000 bytes.

**Rollout status:** Phases 1–4B and the reviewed aggregate workflow are implemented in dev. Current regression: **1026/1026 Core**, **49/49 root UI**, **137/137 PluraDash**, and **91/91 CLI**, plus production builds, exact-artifact review, and two complete Field Notes browser flows. Restricted multi-user production proof, waitlist/full-event operations, live default-mount/R2/GitHub quota and expiry verification, other-OS checks, canonical package distribution, and clean Node 22 installation on every supported OS remain open. `@specy/cli` remains **0.1.0 / protocol 1** with no version upgrade planned.

## 4. API and dashboard

Core mounts tenant/project routes in `api/routes/projects.ts`:

- `GET/POST /api/tenants/:tenantId/projects`
- `POST /api/tenants/:tenantId/projects/map-legacy`
- `GET/PATCH /api/projects/:projectId`
- `PUT /api/projects/:projectId/content-scope`
- `GET/POST /api/projects/:projectId/bindings`
- `POST /api/projects/:projectId/bindings/:bindingId/verify`
- `POST /api/projects/:projectId/bindings/:bindingId/detach`
- `GET/POST /api/projects/:projectId/deploy-targets`
- `POST /api/projects/:projectId/deploy`
- `POST /api/projects/:projectId/archive|restore|delete`

Every binding mutation verifies that the binding belongs to the project in the
URL. List/detail DTOs exclude raw configs, target configs, baselines, secret
references, tokens, credentialed URLs and raw vendor errors. `hasSecretRef` is a
boolean and status messages are generic German text.

Lazy German pages are available at `/projects` and `/projects/:projectId`.
Navigation appears only after the server confirms read capability. The pages
include metadata, counts, content-scope assignment, safe resources, deploy and
lifecycle confirmations. Existing content-creation flows keep their shared
default until a scope is explicitly assigned.

Project slugs auto-generate from display names with German-aware normalization
and deterministic `-2`, `-3`, … suffixes on collisions. Suffix-aware truncation
preserves valid slug syntax at the 80-character boundary. Manual slug edits
override automation. Active and archived projects use separate tabs; archived
cards and the detail header expose restore and hard-delete actions only to
workspace admins. Hard delete still requires the explicit content/resource
disposition form.

The project list uses 50-row pages with German previous/next controls. Changing
the workspace, search text or status tab returns to the first page. Filter
controls remain mounted during reloads, and stale responses cannot replace a
newer query's results.

## 5. Lifecycle

### Archive and restore

Archive runs fail-closed preflight, locks the project, marks it archived and
disables deploy targets without detaching bindings or deleting external
resources. Compilation and new resource creation require an active project.
Restore reactivates metadata but leaves targets disabled and marks live bindings
pending with incremented evidence generations. Fresh verification and explicit
target opt-in are required.

### Hard delete

Hard delete is an explicit saga:

1. Archive first and choose content disposition (`reassign`, `share`, `delete`)
   plus a disposition for every live binding (`detach` or `external_delete`).
2. Core and plugin preflights fail closed on denial, exception, timeout, unknown
   provider, registry drift or budget overflow.
3. The operation ledger distinguishes newly created work from an existing
   `requested` row. Existing unconfirmed external work is never repeated merely
   because a Worker retried.
4. Provider deletion, where requested, is confirmed before Core records it.
   Detach alone never claims external deletion. Confirmation-write failure stops
   automatic repetition for manual reconciliation.
5. The final transaction rechecks live bindings, targets, content references and
   projected objects, applies the explicit content disposition, preserves audit
   history and only then deletes the project. Any failure leaves the project
   archived and restorable with an incomplete-step error.

## 6. Build-time hooks

- **`projects.sections`** — UI `transform`, dispatched by
  `src/components/projects/ProjectSections.tsx`. Trusted React cards are filtered
  by contribution role (`requiredRole`: minimum platform tier or exact custom
  role) and server capabilities (`requiredCapability`), deduplicated, capped at
  12 and isolated with ErrorBoundaries. Contributions reload when the safe
  project DTO, capabilities or user identity/roles/claims change, while identical
  inline-literal inputs do not cause effect loops. This is not a runtime slot.
- **`projects.lifecycle`** — API `transform`, dispatched by
  `api/lib/projectHooks.ts`. Handlers return read-only descriptions/decisions.
  A 5s timeout and bounded handlers/output apply; failures deny archive/delete.
  `guard` is not a valid Core hook kind.

The authoritative dispatch table is
[`../agents/plugin-hooks.md`](../agents/plugin-hooks.md). Annotation lint passes;
database backfill and `--check` still require a Supabase PAT.

## 7. Dedicated project Edge-DB contract

The selected synchronization model is **one exclusive DB per Core project**, not
shared multi-project use of one DB. Project assignment is optional during
provisioning: an omitted/null `projectId` preserves the legacy workspace DB with
no project pin and the previous single-legacy-DB cardinality. A supplied UUID
activates the dedicated model. Each dedicated DB mirrors shared rows plus its
own project's rows. Shared events fan out to all workspace DBs; project events
route only to the matching DB. Scope moves emit old and new envelopes so mirrors
converge. Reconcile reads only allowed entry IDs and prunes other rows in the
verified target DB. Legacy unmapped DBs receive shared rows only.

`expected_tenant_id` and `expected_project_id` are pinned in
`_specy_project_config`. Edge-runtime `0.4.0` fails closed on a missing or
mismatched pin and applies shared-or-current-project predicates to content and
grant queries. Legacy unmapped DBs receive shared rows only until their
service-led mapping completes.

Archived projects and their bindings, deploy targets, edges and project-owned
unbound resources are excluded from the topology DTO. Legacy unassigned
resources remain visible, and archiving never deletes history or infrastructure.

This does not authorize shared multi-project use of one DB. Such a model would
require a separate design for grants, policies, routing and public delivery.

## 8. Blob/R2 contract

Core already supports `kind: 'blob'`; no Core vendor implementation was added.
The generic provider contract now supports explicit idempotent external deletion
and versioned blob artifacts. Customer-repository `r2_buckets` are compiled and
merged by binding handle, separately from the Specy Worker's Core-owned BIPS
`r2_buckets` configuration.

Edge-runtime `0.4.0` also provides a server-side R2 adapter with shared JWT/JWKS
authentication, tenant/project pins, operation allowlists (`read`/`list` by
default), relative-prefix allowlists and safe-key validation. Raw buckets and
object bodies must never be exposed to browsers. Dedicated provider credentials,
bucket ownership registry, registration and live Cloudflare verification remain
plugin responsibilities.

## 9. Verification and open rollout gates

Implemented-local evidence includes Core, plugin, UI, compiler, runtime, hook
lint, production build and bundle-budget suites. Two-project/two-tenant consumer
fixtures cover direct/queued reconcile, forged events, scope moves and stale
cleanup. R2 tests cover ownership, failed probes, deterministic artifacts,
unknown-bucket denial and explicit deletion.

Still required before production rollout:

- apply Core/plugin migrations twice on disposable staging and run real
  Postgres RLS/RPC/concurrency tests, including standard-form assignment,
  registration-pair moves, duplicate-pair rejection and delete dispositions;
- run authenticated two-workspace/two-project D1 and GitHub flows;
- run `hooks:sync` and `hooks:sync -- --check` with a Supabase PAT;
- publish or mirror `@specy/edge-runtime@0.4.0`, then perform a clean external
  install/build/deploy (the local workspace link is insufficient);
- verify real R2 credentials, bucket ownership, allowed/denied operations and a
  deployed customer Worker;
- complete the manual runbook in the plan, including redaction and cross-tenant
  denial checks.

No live migration, external publication or customer deployment is claimed by
this development implementation.

## 10. Edge-Cloud storage and content assignment (implemented 2026-12-28)

**Status:** code phases implemented; live staging and production rollout gates
remain open. D1–D7 are confirmed in
[`../plans/plans-archive/project-edge-cloud-content-lifecycle.md`](../plans/plans-archive/project-edge-cloud-content-lifecycle.md).

### Deletion and provider lifecycle

- `202612280001_project_resource_deletion_guards.sql` adds global live-binding
  checks, per-resource advisory locks, generation-fenced operations and standalone
  operations for legacy/unassigned resources. Binding creation shares the same
  lock and rejects resources with requested/confirmed deletion.
- Project deletion detaches Core bindings before retain finalization or external
  deletion. Provider inventory includes registered-but-unbound resources, and
  restrictive plugin references require explicit retain/delete dispositions.
- External deletion requires workspace admin and zero live bindings in every
  project. Detached history does not block deletion. Pending operations are
  returned as safe DTOs and block final project deletion until reconciled.

### Shared storage accounting

- `202612280002_tenant_storage_bucket_accounting.sql` changes object identity to
  `(source_mount_id, object_key)`, adds reservation state/generations and enforces
  owner plus workspace quota in PostgreSQL. Default Specy and Edge-Cloud writes
  use the same `public.tenant_storage_allocations`; no Edge-Cloud-specific quota
  exists.
- Reservation/finalize/release RPCs compensate failed vendor writes and restore
  previous versions. Pending and active rows count toward usage. Unlimited access
  comes only from the authoritative storage policy.
- `GET /api/media/storage-usage` returns one workspace total and per-mount usage.
  The `storage.mount.resolve` API transform hook supplies safe provider labels;
  unhandled external mounts fail closed and never fall back to `MEDIA_BUCKET`.
- Edge-Cloud object I/O stays in the customer worker. Edge-runtime `0.4.0`
  catalog callbacks reserve/finalize/release metadata through PluraDash; object
  bytes never pass through Core. Bucket deletion requires zero global live
  bindings **and** zero tracked objects.

### Content inventory and assignment

- `GET /api/projects/:projectId/content-inventory` provides paginated safe
  available/assigned inventory for forms, registration links, products, pages,
  page schemas and objects. Explicit column allowlists exclude content bodies,
  schemas, tokens, secret references and private product fields.
- `POST /api/projects/:projectId/content-assignments` assigns bounded batches with
  optimistic versions, `projects.write` plus the mapped content permission
  (`forms.write`, `pages.write`, `objects.write` or `products.write`). Standard
  forms use a typed row in migration `202612280004`; migration `202612280005`
  fixes cross-table record-field validation in the shared scope trigger. Safe
  error categories distinguish missing migrations, permissions, concurrency and
  scope conflicts.
- Registration links and registration forms are assignable. A linked pair moves
  or shares atomically and cannot be split by direct single-row updates; selecting
  both sides in one batch is rejected with German guidance. Legacy formless links
  and orphan forms remain supported. Generated objects remain source-controlled.
  Product assignment atomically moves the canonical page, generated object,
  linked event pages and exclusively owned schemas, then revalidates references.
  A page-schema item may set `includeDependencies: true` only after explicit
  confirmation. The RPC then moves dependent product aggregates and plain pages
  together with the schema in one transaction (maximum 250 referencing pages),
  defers selected-schema/final validation to the outer batch, and returns
  `dependentPages`. Without that flag, incompatible schema-only assignment stays
  blocked; other-project pages are never moved implicitly.
- `ProjectContentInventory` shows **assigned content only** under
  **Projektinhalte**. **Nicht zugewiesene Workspace-Inhalte** opens in a separate
  dialog with type tabs, search, selection, dependency warnings and pagination.
  Assigned rows can be shared back to the workspace. Project counts include
  products and registration links; project deletion applies the chosen share,
  reassign or delete disposition to registration pairs as well.

### Apps and deploy-target management in the project UI

- Project cards show the deploy-target count and link to the project’s **Apps & Deploy-Ziele** section. PluraDash owns the vendor-specific project section; Core remains provider-neutral and introduces no third `resourceKind` besides `binding` and `deploy_target`.
- Assigned PluraDash Apps appear with **Isolate** or **Container** classification in the lazy project section, bindings canvas, accessible list and inspector. Generic lifecycle DTOs preserve optional `appKind` metadata. Missing legacy values default to `isolate`.
- Active projects with `resourcesManage` can add a deploy target through the PluraDash project section; read-only callers do not see the mutation. Existing targets show status and default state. `isDefault` is selection metadata only and does not change authorization.
- `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` uses the existing target’s baseline when `expectedBaselineHash` is omitted and reuses its ID. The restricted RPC still rechecks the expected baseline, so the server fallback does not bypass drift protection.

### Content-assignment repair runbook

The 2026-12-29 live diagnostics confirmed two independent defects:

- SQLSTATE `22P02` (`invalid input syntax for type uuid`) came from casting the **integer** `objects.source_product_id` to UUID during product-object synchronization.
- SQLSTATE `42703` with `record "v_row" has no field "source_product_id"` came from the batch RPC’s generic record, not from the already-installed JSON trigger. `record "new"` errors still refer to the older trigger fixed by `202612280005`.

Migration `202612290002_fix_content_assignment_record_types.sql` canonically replaces both affected functions: it preserves the JSON trigger fix, uses an integer product-source ID, and reads generic row fields through `to_jsonb(v_row)`. With a Supabase PAT and explicit approval for the affected environment, replay that migration:

```bash
npm run migrations -- --replay 202612290002_fix_content_assignment_record_types.sql
```

Do **not** replay `202612280004` or only `202612280005`; the former reintroduces the record-field bug and the latter retains the integer/UUID cast error.

Before retrying the exact reported payloads, the affected diagnostic workspace can run its rollback-safe report and fix preview:

```bash
npm run test:postgres -- projectContentAssignmentReport
```

The preview must show `success_rolled_back` for the three products and for the original schema request with `includeDependencies: true`, with unchanged content and function definitions. The expanded result must report three product aggregates, three dependent pages and one updated schema. The exact diagnostic uses optimistic timestamps, so do not rerun it after the content has changed.

**Atomic dependency handling:** the reported schema is referenced by the three reported product pages. After explicit confirmation, the inventory sends `includeDependencies: true`; the RPC moves those product aggregates/pages and the schema in one all-or-nothing transaction. No manual retry order is required. Omitting the flag preserves the existing `content_assignment_scope_conflict` protection, and cancelling the confirmation sends no mutation.

### Edge-Cloud and topology

PluraDash owns Edge-Cloud registry/UI/mount implementations. Project sections
show registered-unbound and bound buckets, per-bucket usage, bind/detach/
reassign/delete actions and Edge-Cloud labels. Graph DTO version 4 adds safe
assigned-content and App nodes below their project, alongside bindings and before
deploy targets; it never adds unassigned workspace content or invents
content/binding relations. Canvas and accessible list have parity, unassigned resources remain
in a separate tray, and the client normalizes version-2 DTOs during rollout.

# Plan: Core Projects, Nullable Content Scoping & Project Resource RBAC

**Status:** **code-complete (dev) 2026-12-27 — external rollout gates remain open**  
**Plan date:** 2026-12-27  
**Phase 0 status:** local prerequisite/tests complete; live B1–B4/external-worker gate **not passed**. The owner explicitly approved proceeding without waiting for that baseline.  
**Phase 1/3/4/5/6/7 status:** **implemented (dev)**; live migration/provider/package/deployment verification pending  
**Phase 2 status:** PluraDash bindings flowchart **implemented (dev) 2026-12-27**; authenticated live rollout pending  
**Scope:** Specy Core first; PluraDash identity/lifecycle adaptation second; `pluradash.cf_r2` as a separately gated follow-on  
**Builds on:** [`project-resource-bindings.md`](project-resource-bindings.md), [`../platform/project-resource-bindings.md`](../platform/project-resource-bindings.md), [`rbac-rework.md`](rbac-rework.md), [`tenant-roles-and-self-service-registration.md`](tenant-roles-and-self-service-registration.md), and [`hook-registry-runtime-tiers.md`](hook-registry-runtime-tiers.md)

---

## 1. Decision

Introduce a first-class Core `public.projects` entity as the stable application
identity shared by CMS content, resource bindings, and deploy targets. A project
may exist without a GitHub repository and may hold resources from several
plugins. Each binding belongs to exactly one Core project; a project may have
many bindings and deploy targets. Existing `shared`/`exclusive` external-resource
cardinality remains provider-defined and unchanged.

Add **nullable** `project_id` scoping to `pages`, `forms`, `page_schemas`, and
`objects`. Existing rows remain unassigned. For tenant-owned rows,
`project_id IS NULL` means workspace-shared; a UUID means project-owned. Project
scope is initially an organizational and future sync boundary, **not** a new
console-authorization or sub-tenancy boundary.

Integrate project/resource administration with the existing workspace RBAC:
`tenant_users.is_tenant_admin`, root membership, `tenant_roles`, and permission
tags in `tenant_role_definitions.permissions`. Tenant admins manage projects and
resources in their own workspace. Selected capabilities may be delegated to
other root roles through the existing role-definition system. Sub-tenant/SSO
identities receive no project-administration access.

Add two **build-time** hook targets:

- `projects.sections` — UI `transform`, contributing trusted React configuration
  cards to the project detail page;
- `projects.lifecycle` — API `transform`, providing read-only resource
  descriptions and fail-closed archive/delete preflight decisions.

**Do not bundle the R2 provider into the initial Core Projects migration.** R2 is
included below as a gated follow-on because the generic binding contract fits,
but the provider, target baseline configuration, runtime adapter, IAM scope, and
live Cloudflare verification do not yet exist.

**Do not approve multi-project Edge-DB sharing in this plan.** Nullable Core
columns are a prerequisite, not a complete sharing implementation.

---

## 2. Code-assumption audit

This table preserves the **plan-time** findings. The implementation-status section
below records the current code and supersedes assumptions that were true only
before implementation.

The proposal was checked against the current Core and PluraDash workspaces.
“Confirmed” means the code supports the statement as written; “partial” means
the goal is valid but additional work is required; “denied” means the current
code does not support the assumption.

| # | Proposal assumption | Verdict | Code evidence and required correction |
|---|---|---|---|
| A-01 | There is no Core project entity today | **Confirmed** | No `public.projects` table, `project_id` columns, or Core `projects` API exists. `project_bindings` and `project_deploy_targets` use opaque `project_key text` in `migrations/202612260001_project_resource_bindings.sql`. |
| A-02 | Current project identity is PluraDash `workspace_repos.id` | **Confirmed** | `plugins/pluradash/api/edgeDb.ts` sends `projectKey: body.workspaceRepoId`; `api/sync/bindingCompile.ts` requires `workspaceRepoId`; `githubAppDeployTarget.ts` loads repos by `project_key`. `workspace_repos` is defined in plugin migration `020_create_workspace_repos.sql`. |
| A-03 | A Core project can anchor multiple plugins/resources | **Confirmed after identity migration** | The provider registries and `(tenant_id, project_key, handle)` live-handle index already allow different providers on one logical project. At present that logical key is repo-owned, so the Core identity must be introduced first. |
| A-04 | “Strict 1:1 ownership” means one project per plugin/resource | **Denied as a general rule** | Required cardinality is **binding → exactly one project**, **project → many bindings/targets**. External resources remain `shared` or `exclusive`; the current D1 provider is exclusive. Plugin-specific anchors such as one active repo per project belong in the plugin, not in a Core-wide one-plugin/one-project rule. |
| A-05 | The binding kinds already cover R2, KV, domains, and HTTP services | **Confirmed** | `api/lib/bindingTypes.ts` and the manifest schema include `sql`, `kv`, `blob`, `secret`, `http_service`, and `domain`. Native Durable Object/agent bindings have no dedicated kind; an external HTTP agent can use `http_service`, but a native Pi-Durable binding needs a separately versioned contract. |
| A-06 | R2 needs “zero new binding infrastructure” | **Partial** | Core already supports `kind: 'blob'`, provider artifact compilation, deterministic Wrangler merges, and binding-array merging by `binding`. A real `pluradash.cf_r2` provider, bucket ownership verification, lifecycle, target configuration, and tests are still required. |
| A-07 | An R2 typed blob adapter already exists in `@specy/edge-runtime` | **Denied** | `packages/edge-runtime/index.ts` exports only D1-oriented runtime APIs (`SpecyD1Binding`, `createSpecyD1Binding`, auth/read-projection helpers). No R2/blob adapter exists. |
| A-08 | Emitting `r2_buckets` needs no deploy-target changes | **Denied for a safe rollout** | `githubDeployTargetConfigSchema` defaults `managedArrays` to `['d1_databases']`. The R2 rollout must declare `r2_buckets` as compiler-managed and require an empty trusted baseline array, update baselines/hashes and fixtures, and test duplicate/conflicting handles. The generic merge itself can emit `r2_buckets`. |
| A-09 | BIPS already permits plugin-owned `r2_buckets` | **Denied, but a different boundary** | `specs/platform/binding-management.md` reserves `r2_buckets` for the Specy Worker’s own BIPS configuration. That restriction does not prohibit a customer-project compiler from emitting an R2 binding into a **customer repository**. The two Wrangler config surfaces must not be mixed. |
| A-10 | A project can already switch from GitHub to on-prem `workerd` | **Partial** | `DeployTargetProvider` and optional `execute()` provide an extension point, but the current PluraDash source/sync flow is repo-centric and the GitHub target does not implement `execute()`. An on-prem target needs its own source-tree, baseline, secret, receipt, and deployment adapter. |
| A-11 | Repository assignment and resource lifecycle are independent today | **Denied** | `plugins/pluradash/api/bindings/githubBindingAdmin.ts` → `disableRepoAssignment()` disables the target and then detaches **every** binding for that project. This must be changed before a repo can be removed without tearing down unrelated D1/R2/other resources. |
| A-12 | `project_key` can be given a FK directly while remaining text | **Denied as stated** | A Postgres FK cannot directly reference `projects.id uuid` from an unrestricted text value. Use an additive UUID `project_id` with composite tenant/project FKs and compatibility mapping; do not cast arbitrary legacy text in place. |
| A-13 | Core migration can backfill directly from `pluradash.workspace_repos` | **Denied** | Core must not query or migrate plugin-owned tables. Core can backfill from its own distinct binding/target `(tenant_id, project_key)` rows. PluraDash must map its repos through a versioned Core service/API in its own repository. |
| A-14 | Nullable project scoping is appropriate for Core content | **Confirmed with corrections** | None of the four tables currently has `project_id`. Nullable columns preserve existing rows and sharing. However, `tenant_id IS NULL` already denotes global/system rows in some tables, so only `tenant_id IS NOT NULL AND project_id IS NULL` means workspace-shared. |
| A-15 | `ON DELETE SET NULL` is a safe default for project-owned content | **Denied** | Deleting a project must not silently turn app-owned content into workspace-shared content. Use archive-by-default and `ON DELETE RESTRICT`; hard deletion requires an explicit content disposition and lifecycle preflight. |
| A-16 | `WHERE project_id IS NULL OR project_id = :projectId` completes Edge-DB project sharing | **Denied** | That filter can be useful for a deliberately dedicated project DB, but current D1 tables have no `project_id`, outbox events have no project ID, `_specy_project_config` pins only `expected_tenant_id`, the runtime queries only by tenant, grants/policies are not project-aware, and PluraDash enforces one active Edge-DB per workspace. Shared-DB routing needs a separate design. |
| A-17 | Existing tenant/sub-tenant RLS can remain unchanged | **Confirmed for phase 1** | Project scope must not replace `tenant_id`, `sub_tenant_id`, ownership, entry grants, or object read-path projection. Adding project-based console denial would be a separate authorization change requiring its own RLS/RPC audit. |
| A-18 | Existing workspace RBAC can be reused | **Confirmed** | `api/lib/auth.ts` exposes root scope, `tenantRoles`, and `isTenantAdmin`; SQL helpers enforce live membership/support grants; `tenant_role_definitions.permissions` already stores app-referencable tags; `ActiveWorkspaceContext` exposes `TenantOption.is_tenant_admin` for UI hints. |
| A-19 | Tenant admins can already verify/detach every project binding | **Denied** | `api/routes/adminBindings.ts` requires super-admin on every route. In `api/lib/bindingService.ts`, create/reconcile allow a same-tenant admin, but `verifyProjectBinding()` and `detachProjectBinding()` call `userAuth(..., true)`, which requires super-admin. A tenant-facing API and capability checks are required. |
| A-20 | `projects.sections` can use the existing runtime slot unchanged | **Denied** | `<RuntimeSlot />` renders declarative KPI/table/chart/form blocks or a sandboxed Tier-2 bridge, not arbitrary trusted React resource-configuration cards. `PluginAdminSectionPage` currently allows only `connections` and `accounts`, with global-role filtering and no project context. |
| A-21 | `projects.lifecycle` can be an API `observer / guard` | **Denied as a kind** | Core hook kinds are `transform`, `observer`, `slot`, and `action`; there is no core `guard` kind. Use an API `transform` for read-only description/preflight decisions. A post-commit notification, if ever needed, should be a separate observer target. |
| A-22 | Detach is external infrastructure deletion | **Denied** | Current detach is terminal Core history and explicitly leaves the external resource and deployed apps unchanged. Project deletion needs an explicit provider-specific external-deletion workflow with write-after-confirm; it must not be represented as a detach call. |
| A-23 | Custom domains can be added as a wholly new Core registry | **Denied** | `public.page_domains`, `page_schemas.frontend_url`, and page domain fields already exist. A future project domain section must integrate/map these contracts rather than create a duplicate domain authority. |
| A-24 | B1–B4 is ready for live verification exactly as documented | **Code prerequisite fixed in dev; live gate remains open** | `plugins/pluradash/api/edgeSyncConsumer.ts` now scopes direct/queued grant reads, entity/schema/grant ownership, policies and Edge-DB row/project ownership by tenant. Global schemas require an explicit published-page reference. Source/inventory failures fail closed, and reconcile prunes stale/cross-tenant rows only in the verified target DB. Thirteen two-tenant/two-project regression tests pass. Live verification remains pending; the owner explicitly approved proceeding without it. |
| A-25 | `@specy/edge-runtime` is already publicly installable | **Denied for 0.1.0 and current 0.2.0** | It is a local npm workspace linked as `packages/edge-runtime`. On 2026-12-27, `npm view` returned `E404` for both `0.1.0` and `0.2.0`. External customer builds need a registry/mirror artifact or a changed dependency strategy. |

### Consequences for the plan

1. The A-24 code prerequisite is fixed and regression-tested; prove the live
   B1–B4 baseline before adding another provider or identity migration.
2. Use an expand/contract identity migration; do not rewrite opaque keys in a
   single big-bang migration.
3. Separate repository disablement from resource detach (A-11).
4. Treat archiving as non-destructive and hard deletion as an explicit saga.
5. Keep arbitrary plugin configuration UI and lifecycle guards build-time only.
6. Publish/mirror the runtime package before any external customer-worker test.

---

## 3. Architectural invariants

### 3.1 Identity and cardinality

- `public.projects.id` is the stable Core application identity.
- `tenant_id` remains the workspace isolation boundary. Every project and every
  project-owned row must belong to the same tenant.
- A project has zero or more bindings and zero or more deploy targets.
- A binding/target references exactly one project. A deploy target is optional;
  a project can exist before any repository or target is connected.
- One default deploy target per project remains enforced.
- Provider handle uniqueness remains per project. External resource sharing is
  still determined by each `BindingProvider`; do not weaken the exclusive index.
- Plugin anchor tables may enforce their own 1:1 relation, for example one
  active `workspace_repos` row per project, but Core must not generalize that to
  all plugins.
- Core project labels come from `public.projects`; plugin descriptions enrich
  them with repository/target metadata and never become the identity source.

### 3.2 Content scope

For the four initial content tables:

| Condition | Meaning |
|---|---|
| `tenant_id IS NOT NULL AND project_id IS NULL` | Workspace-shared content |
| `tenant_id IS NOT NULL AND project_id = <uuid>` | Content owned by that project in the same workspace |
| `tenant_id IS NULL AND project_id IS NULL` | Existing global/system-owned row where the current model permits it; **not** workspace-shared |
| `tenant_id IS NULL AND project_id IS NOT NULL` | Invalid |

Existing rows are backfilled with `project_id = NULL`; no existing content is
automatically assigned to a repo-derived project. New content created inside a
project detail view may default to that project. Other creation flows retain
their current shared default until the UI explicitly offers a scope selector.

### 3.3 Authorization boundary

- Project scope does not implicitly grant or revoke console access.
- Existing ownership, root membership, sub-workspace scope, entry grants,
  publish tokens, and object read/write-path enforcement remain authoritative.
- Project/resource capabilities govern project metadata and resource-management
  APIs only. `projects.write` does not grant page/form/object write access.
- Public delivery and customer-app authorization require a separate project-
  aware design before project filtering is exposed there.

---

## 4. Core data model

### 4.1 `public.projects`

Create an idempotent Core migration, registered in
`scripts/lib/migration-order.mjs` above the catalogue repair tail:

```text
public.projects
  id          uuid PK DEFAULT gen_random_uuid()
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE
  slug        text NOT NULL
  name        text NOT NULL
  status      text NOT NULL DEFAULT 'active'  -- active | archived
  legacy_key  text NULL                       -- temporary expand/contract mapping
  created_by  uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
  created_at  timestamptz NOT NULL DEFAULT now()
  updated_at  timestamptz NOT NULL DEFAULT now()
```

Constraints/indexes:

- `slug`: trimmed, 1–80 characters, lowercase DNS-style slug; unique per tenant
  using `lower(slug)`.
- `name`: trimmed, 1–120 characters.
- `legacy_key`: maximum 128 characters, nullable, unique per tenant while the
  compatibility mapping exists.
- Add `UNIQUE (id, tenant_id)` so dependent tables can use composite FKs.
- Index `(tenant_id, status, name)` and `(tenant_id, legacy_key)` where present.
- Use the existing `set_current_timestamp_updated_at()` trigger.
- Enable RLS. Direct hard delete is not granted; archive/delete flows use the
  guarded service/RPC contracts below.

`legacy_key` is temporary compatibility metadata, not a second permanent
identity. It is removed only in a later contract-removal phase.

### 4.2 Project audit and lifecycle evidence

Add `public.project_audit_log` with project/tenant, action, actor kind/user,
from/to status, safe reason, safe metadata, and timestamp. Record create,
rename, scope changes, archive/restore, preflight denial, detach, external
cleanup confirmation, and delete. Audit rows must not contain raw binding
configuration, target baselines, secret references, tokens, or vendor errors.

If external deletion is implemented, add an idempotent lifecycle-operation
ledger keyed by `(project_id, operation, provider_key, provider_resource_id)`.
It records requested/confirmed/failed states and the provider evidence
reference. External side effects must never be repeated merely because a Worker
retry occurred.

### 4.3 Binding/target identity: expand → migrate → contract

Do not immediately drop or reinterpret `project_key`.

**Expand:**

1. Add nullable `project_id uuid` to `project_bindings`,
   `project_deploy_targets`, and `project_binding_audit_log`.
2. Backfill Core projects from distinct Core-owned
   `(tenant_id, project_key)` pairs in bindings/targets. Store the old value in
   `projects.legacy_key`. Use deterministic safe fallback names/slugs; PluraDash
   can later supply the repository display name.
3. Backfill each Core row’s `project_id` through `(tenant_id, legacy_key)`.
   Abort/report on unmatched or ambiguous rows; never silently drop them.
4. Add composite FKs `(project_id, tenant_id) REFERENCES public.projects(id,
   tenant_id)` and new indexes/unique indexes based on `project_id`.
5. Keep old columns/indexes temporarily for old writers. New unique enforcement
   uses `project_id`; compatibility wrappers resolve both `projects.id::text`
   and `legacy_key`.

**Migrate:**

1. Add nullable `project_id` to `pluradash.workspace_repos` in a new plugin
   migration with a matching guarded downmigration. Add a unique active mapping
   appropriate to the plugin’s one-repo-per-project rule.
2. A PluraDash Worker-service backfill calls the versioned Core project service
   to create/find each project and then writes only its own `workspace_repos`
   mapping. Plugin SQL does not issue DML against Core project/binding tables.
3. Update Core services and PluraDash providers to resolve by `project_id`, with
   a short, audited legacy-key fallback. Validate project tenant on every read,
   verification, compile, and deploy.
4. Introduce project-ID-aware RPCs and DTOs. Old RPCs remain temporary wrappers;
   do not grant them to browser roles. New writes use `project_id` and preserve
   the old text field only for compatibility.
5. Update compilation receipts and cache keys to carry stable Core project ID.
   Bump receipt/compiler contract versions when identity semantics change;
   previously issued receipts must fail closed rather than be reinterpreted.
6. After every binding/target row is mapped and old writers are retired, set
   `project_id NOT NULL` on `project_bindings` and `project_deploy_targets`.
   The four content `project_id` columns remain nullable by design. Until that
   point, project-ID unique indexes must include their intended null/legacy
   transition predicates while the old indexes continue protecting old writers.

**Contract:**

Only after all Core/plugin consumers, backfills, tests, and receipt consumers
are migrated may `legacy_key` and the old binding/target `project_key` columns
be deprecated and eventually removed. Historical audit text may be retained as
history. This removal is a separately reviewed breaking change, not part of the
first deployment.

### 4.4 Nullable content columns and dependency integrity

Add nullable `project_id` to:

| Table | Initial default | Rules |
|---|---|---|
| `pages` | `NULL` for existing/shared pages; optional project selector for new pages | A shared page may reference only shared/global schemas. A project page may reference its own or a shared/global schema, never another project’s schema. |
| `forms` | `NULL`; optionally project-owned | Answers, notifications, registration links, and mail delivery derive scope through `form_id`; do not duplicate a mutable project value initially. Registration-system forms remain shared unless explicitly redesigned. |
| `page_schemas` | `NULL` workspace-shared; existing global/system schemas remain `tenant_id NULL` | Project-owned schemas cannot be referenced by shared pages or another project’s pages. Preserve global `api_slug` uniqueness and existing public API identifiers in phase 1. |
| `objects` | `NULL` workspace-shared; optionally project-owned | Preserve object RPC projection and grants. System-projected product/event objects inherit scope through their source pipeline; manual scope edits on projected rows are refused. |

Use composite tenant/project FKs and `ON DELETE RESTRICT`. Add triggers that
validate cross-entity scope and tenant consistency. Changing `project_id`
requires the existing content-write permission **and** project-scope permission;
a cross-tenant entry write grant must not be able to reorganize the owning
workspace’s projects.

Audit dependent contracts before implementation, including:

- `forms_answers`, form notifications, registration links, and mail jobs;
- `page_schema_specs`, schema templates, frontend targets, and agent logs;
- product/event aggregate pages and system-projected objects;
- `entry_access_grants` (remain entry-based), `object_role_policies`
  (remain workspace/sub-workspace-scoped initially), and publish tokens;
- existing `page_domains` and schema frontend/domain configuration.

Do not change existing slug/share-slug uniqueness or public routing in this
phase. Reusing the same public slug in different projects requires a separate
routing and index design, especially because `page_schemas.api_slug` is already
a stable global API identifier.

---

## 5. Workspace RBAC integration

### 5.1 Reuse the existing authority model

Use the existing distinctions:

- `user_roles`: platform feature roles; global `admin` does **not** imply
  workspace administration.
- `tenant_users`: active workspace membership, root versus sub-tenant scope,
  `is_tenant_admin`, and support-grant liveness.
- `tenant_roles` + `tenant_role_definitions.permissions`: delegated workspace
  capabilities.
- `specy-console` audience + non-legacy claims + `sub_tenant_id IS NULL` for
  console administration.

Add a DB helper such as
`has_tenant_permission(target_tenant_id, target_user_id, permission)` following
`has_tenant_role()` and `is_tenant_admin()`: fixed `search_path`, stable,
`SECURITY DEFINER`, active root membership, exact permission-tag matching, and
support-grant revocation/expiry checks. Tenant admin authority comes from
`is_tenant_admin`, not from assigning the reserved `tenant-admin` role name.

The Worker must verify the session and match `auth.userId`/`auth.tenantId` to
the project before using a service-role client. A caller-supplied user or tenant
ID is never authority. RLS and RPCs provide defense in depth; UI hidden buttons
are only hints.

### 5.2 Capability tags

Initial assignable tags:

| Tag | Allows |
|---|---|
| `projects.read` | List/view project metadata and safe project summaries |
| `projects.write` | Create/rename projects and assign content scope; does not grant content editing itself |
| `projects.resources.read` | View sanitized bindings and deploy-target status for accessible projects |
| `projects.resources.manage` | Create, explicitly verify, and detach bindings; configure deploy targets in the same workspace |
| `projects.deploy` | Compile/deploy an already authorized ready target; does not allow target-config writes |

Tenant admins implicitly hold all capabilities. Archive/restore and hard delete
remain tenant-admin-only in phase 1 rather than becoming delegable tags.
Global provider health/recovery and the cross-workspace overview remain
super-admin platform surfaces. A tenant-scoped recovery must never call the
current unfiltered all-tenant `cfD1BindingProvider.recover()` path.

Tenant admins manage these tags through the existing tenant-role definitions
API/UI. No parallel project-role or project-membership system is introduced in
the first phase. Per-project user assignments can be considered later, but must
reuse workspace users/roles and must not create a second unrelated identity
model.

### 5.3 Authorization matrix

| Principal | Project read | Metadata/scope write | Resource manage | Deploy | Archive/delete |
|---|---:|---:|---:|---:|---:|
| Active root tenant admin, own workspace | Yes | Yes | Yes | Yes | Yes, after preflight |
| Root role with matching permission tag | Per tag | Per tag | Per tag | Per tag | No in phase 1 |
| Root member without a matching tag | No project-admin API access | No | No | No | No |
| Sub-tenant/SSO identity | No console project administration | No | No | No | No |
| Global `admin` without workspace membership | No implicit tenant access | No | No | No | No |
| Super-admin | Existing global binding overview only | Only through authorized workspace membership | Only through authorized workspace membership | Only through authorized workspace membership | Only through authorized workspace membership |
| Support | Only under the existing documented support/grant model; never broadened by project hooks | Same | Same | Same | Same |

Existing content access remains governed by current content RLS/RPC rules even
when a principal cannot administer the project itself.

### 5.4 Required changes to current binding authorization

- Keep `/api/admin/bindings/*` as the super-admin cross-workspace operations
  surface.
- Add tenant-facing project routes rather than relaxing `requireBindingsAdmin`.
- Replace the current split behavior in `bindingService.ts` with one explicit
  capability matrix for create/read/verify/detach/target-write/deploy.
- Load the Core project first and require `project.tenant_id === auth.tenantId`
  (or an authorized support scope). Never accept an arbitrary opaque key.
- Scope every provider list/describe/verify/recover call to the authorized
  tenant/project. Provider methods must recheck external resource ownership.
- Return server-computed capabilities to the UI. `ActiveWorkspaceContext` and
  JWT claims may drive hints, but cannot be the final authorization decision.

---

## 6. API and dashboard surface

### 6.1 Tenant-facing API

Mount a new Core project router in `api/index.ts`; exact route names may follow
the existing `/api/tenants/:tenantId/...` convention:

| Route | Capability | Behavior |
|---|---|---|
| `GET /api/tenants/:tenantId/projects` | `projects.read` | Paginated projects with safe resource counts and caller capabilities |
| `POST /api/tenants/:tenantId/projects` | `projects.write` | Create an active project; audit |
| `GET /api/projects/:projectId` | `projects.read` | Project detail, sanitized bindings/targets, content counts, capabilities |
| `PATCH /api/projects/:projectId` | `projects.write` | Rename/slug/change metadata; optimistic version check |
| `POST /api/projects/:projectId/archive` | Tenant admin | Preflight, disable targets, archive without detaching resources |
| `POST /api/projects/:projectId/restore` | Tenant admin | Restore metadata; targets/bindings require explicit re-verification/opt-in |
| `POST /api/projects/:projectId/delete` | Tenant admin | Hard-delete saga only after resource/content disposition and confirmed cleanup |
| `GET /api/projects/:projectId/bindings` | `projects.resources.read` | Safe binding DTOs only |
| `POST /api/projects/:projectId/bindings` | `projects.resources.manage` | Provider-specific verified creation through the Core service |
| `POST /api/projects/:projectId/bindings/:bindingId/verify` | `projects.resources.manage` | Explicit verification of an own-project binding |
| `POST /api/projects/:projectId/bindings/:bindingId/detach` | `projects.resources.manage` | Reason-required terminal detach; external resource unchanged |
| `GET/POST /api/projects/:projectId/deploy-targets` | Read/manage capability | Safe target inventory/configuration through registered target providers |
| `POST /api/projects/:projectId/deploy` | `projects.deploy` | Existing deterministic compile/receipt flow, additionally requiring an active project |

All list/detail responses exclude raw `config_json`, `target_config`, baseline
contents, secret references, tokens, private keys, credentialed URLs, and raw
vendor errors. `hasSecretRef` remains a boolean. Errors use safe German messages
and stable machine-readable codes.

### 6.2 Dashboard

Add lazy German routes:

- `/projects` — workspace project list, scope/status filters, create action;
- `/projects/:id` — metadata, content scope, resource sections, deploy targets,
  lifecycle actions, and caller capabilities.

Use `ActiveWorkspaceContext` for the current workspace and server-returned
capabilities for actions. Add navigation only for users with project read
access. Keep the existing super-admin `/admin/bindings` page unchanged. New
pages must remain lazy and satisfy frontend bundle-budget tests. Do not expose
implementation notes, feature-flag behavior, default values, or hook/runtime
metadata in the UI.

---

## 7. Hook contracts

### 7.1 `projects.sections` — UI `transform`, build-time only

Purpose: trusted plugins contribute arbitrary React resource/configuration
cards to `/projects/:id`.

Proposed context:

```ts
interface ProjectsSectionsHookContext {
  project: SafeProjectDto;
  capabilities: ProjectCapabilities;
  sections: ProjectSectionDescriptor[];
}

interface ProjectSectionDescriptor {
  id: string;                 // unique within providing plugin
  pluginId: string;           // generated attribution is authoritative
  title: string;              // German user-facing copy
  description?: string;
  order?: number;
  requiredCapability?: ProjectCapability;
  component: ComponentType<ProjectSectionProps>;
}

interface ProjectSectionProps {
  project: SafeProjectDto;
  capabilities: ProjectCapabilities;
  refresh: () => Promise<void>;
}
```

Rules:

- Dispatch through an annotated `PROJECTS_SECTIONS_HOOK` constant and
  `getPluginHooks()`; sort by `order`, reject duplicate plugin/section IDs.
- Filter by plugin accessibility and server-computed capabilities. API routes
  remain authoritative; a hidden section is not a security boundary.
- Render each section inside an ErrorBoundary and apply a bounded section count.
  A failing plugin section must not crash the Core project page.
- Plugin mutations use documented Core/plugin APIs with the caller’s session;
  sections never receive service-role clients, raw configs, or secrets.
- PluraDash can contribute Repository & Deploy Target, Edge-DB, R2, and domain
  sections. Domain sections must integrate the existing domain contracts.
- This is not a Tier-1 runtime slot and is not exposed to MCP/runtime builders.
  If tenant-configurable declarative badges are wanted later, use a separate
  plugin-owned `slot` target with a strict JSON Schema and `<RuntimeSlot />`.

### 7.2 `projects.lifecycle` — API `transform`, build-time only

Use one transform target for read-only description and preflight decisions:

```ts
interface ProjectLifecycleHookContext {
  action: 'describeResources' | 'beforeArchive' | 'beforeDelete';
  project: SafeProjectDto;
  actor: VerifiedAuthSession;
  resources: SafeProjectResourceSummary[];
  decisions: ProjectLifecycleDecision[];
  descriptions: ProjectResourceDescription[];
}

interface ProjectLifecycleDecision {
  pluginId: string;
  allowed: boolean;
  code: string;
  message: string;          // safe German text
  resourceRefs?: string[];
}
```

Semantics:

- `describeResources`: batched, side-effect-free badges such as `1 D1 · 2 R2 ·
  GitHub dev`; no per-row vendor calls and no raw errors. Failure marks the
  summary unavailable rather than inventing health.
- `beforeArchive` / `beforeDelete`: plugins append allow/deny decisions. Any
  denial, handler exception, timeout, unknown provider, or registry drift fails
  closed. Use a bounded timeout (5 seconds) and bounded resource batches.
- Handlers are preflight-only: no external deletion, detach, or other mutation.
  Core independently checks live bindings, targets, content references, and
  unknown providers, so an uninstalled plugin cannot accidentally authorize
  deletion.
- Do not annotate this as `guard`; `guard` is not a supported Core hook kind.
  Do not use an observer for preflight because observer return values are
  ignored. A future post-commit `projects.lifecycle.changed` observer would be
  a separate target and could never roll back a committed Core mutation.

### 7.3 Archive/delete workflow

**Archive is non-destructive:**

1. Authorize and run preflight.
2. Lock the project and re-check state/resources to avoid TOCTOU races.
3. Mark the project archived and disable deploy targets while preserving their
   configuration and binding history.
4. Block compilation and new resource creation while archived.
5. Do **not** detach or delete external resources automatically. Restore requires
   explicit target opt-in and fresh verification.

**Hard delete is an explicit saga:**

1. Preflight reports every Core/plugin resource and content dependency.
2. The tenant admin chooses explicit content disposition (reassign, share, or
   delete) and per-resource detach versus external deletion. Detach alone never
   claims external deletion.
3. Provider-specific external deletion, where requested, completes and is
   confirmed before Core records it. Retries are idempotent.
4. Only when no restrictive references remain may the Core project row be
   deleted. Audit history remains without exposing secrets.
5. Any failure leaves the project restorable and reports the incomplete step;
   no automated `ON DELETE SET NULL` content sharing occurs.

### 7.4 Registry work required at implementation time

- Add annotated constants beside their dispatch modules (or in the shared Core
  target file for multi-site UI dispatch).
- Wire actual call sites; collectors without call sites are not acceptable.
- Update `specs/agents/plugin-hooks.md` §2 with target, scope, kind, dispatch,
  context, and status.
- Run `npm run hooks:sync -- --lint`, backfill with `npm run hooks:sync`, and
  verify `--check` against the live registry.
- Update PluraDash `hook_metadata` and handlers in the separate plugin repo.
- Keep both targets `build_time`; no runtime JSON Schema is required unless a
  separate runtime-tier target is introduced.

---

## 8. Edge-DB project scoping: later gated design

The current implementation has all of the following constraints:

- `pluradash.edge_databases` enforces one non-deleted Edge-DB per workspace and
  the D1 binding is exclusive.
- Core outbox messages contain tenant/entity IDs but no project ID.
- D1 `pages`, `objects`, and `page_schemas` have no `project_id`.
- `_specy_project_config` stores `expected_tenant_id`, not project identity.
- `packages/edge-runtime` authenticates/pins tenant and queries rows by tenant;
  it has no expected-project or project-filter contract.
- Grants and role policies are not project-aware.
- The reconciler grant query currently lacks a tenant filter (A-24).

Therefore, nullable Core columns must not be deployed together with a claim
that Project A and Project B are isolated in D1.

A later Edge-DB plan must choose and test one or both models:

1. **Dedicated project DB:** one exclusive DB per project; sync shared rows plus
   the selected project’s rows; pin `expected_project_id`; update quota and
   provisioning; filter grants/policies and prune correctly.
2. **Shared workspace DB:** store nullable `project_id` in every mirrored table;
   route each event to the correct DB/project; preserve shared rows once; add
   project-aware runtime queries and authorization; update config, grants,
   policies, reconcile/prune, and client adapters.

For either model, specify behavior when content moves between `NULL` and a
project, when a project is archived/restored, when grants change, and when a
binding moves between DBs. Include two-project/two-tenant negative fixtures.
This work requires its own migration/checksum plan for bundled D1 migrations,
runtime package version, compiler receipt contract, and rollout/backfill.

### Prerequisite reconciler hardening

Before the B1–B4 smoke test:

- Add `.eq('tenant_id', msg.tenantId)` to the reconcile grant query.
- Add explicit tenant ownership predicates to entity/schema/grant reads; global
  schemas require an explicit allowed global/reference path, not a blanket
  cross-tenant read.
- Ensure reconcile deletes only the target DB’s stale rows and never copies another
  tenant’s grants.
- Add a two-tenant regression fixture proving that Tenant B grants never appear
  in Tenant A’s D1, including initial direct reconcile and queued reconcile.

---

## 9. `pluradash.cf_r2` follow-on (not in the initial Core rollout)

Start only after the live B1–B4 gate and the Core project identity contract are
stable.

### Provider and lifecycle

- Implement `BindingProvider` with `providerKey: 'pluradash.cf_r2'`,
  `supportedKinds: ['blob']`, strict non-secret config/resource schemas, and an
  explicit sharing policy (exclusive by default unless shared buckets are a
  reviewed requirement).
- Verify bucket existence, account/tenant ownership, and required permissions
  before insert and on explicit verification/deploy resolution. Do not assume
  the D1 API token has R2 permissions; define and provision the least-privilege
  R2 credential separately through the plugin’s approved secrets/BIPS flow.
- Implement safe batch descriptions, inventory, generation-ticket verification,
  detach semantics, and bounded recovery where supported. Unknown/cross-tenant
  buckets fail closed.

### Compilation and runtime

- Emit `r2_buckets: [{ binding: handle, bucket_name: ... }]` and only the
  necessary generated adapter/package patches.
- Add `r2_buckets` to the target’s `managedArrays`; require an empty trusted
  baseline array. Recapture/hash affected baselines and test duplicate handles,
  unmanaged baseline rejection, deterministic output, and stale receipts.
- Add a typed R2/blob adapter to `@specy/edge-runtime` with an explicit security
  contract: server-side JWT verification, tenant/project pinning, authorized key
  prefixes/operations, and no raw bucket exposure to browsers.
- If `0.1.0` has already been published for the D1 smoke test, release the R2
  adapter as a new version (for example `0.2.0`) and update the compiler pin;
  never mutate an already published `0.1.0` artifact.
- Keep customer-repository `r2_buckets` compilation separate from the Specy
  Worker’s core-owned BIPS `r2_buckets` configuration.

### R2 exit gate

A real Cloudflare account must verify bucket creation/ownership probes,
verification failure without a Core row, deterministic Wrangler output, secret
redaction, cross-tenant denial, a clean external package install, and an
actual deployed customer Worker performing authorized and denied R2 operations.

---

## 10. Implementation sequence and exit gates

| Phase | Core work | PluraDash/plugin work | Exit gate |
|---|---|---|---|
| **0 — Prove the baseline (local complete; live open)** | Local B1–B4 tests and tarball clean-room dry-run build pass; live Core migration/RPC/RLS and real external deploy remain pending | A-24 fixed; real D1/GitHub/Worker smoke remains pending | **Not passed.** Owner explicitly approved proceeding without waiting; do not claim this gate passed |
| **1 — Core project foundation (implemented dev)** | Added `projects`, audit/lifecycle evidence, root RBAC helper/policies, project service/routes and lazy list/detail | Mapping services added in PluraDash | Local capability/DTO/UI tests pass; live cross-tenant and sub-tenant denial still requires staging |
| **2 — PluraDash bindings flowchart** | **Implemented (dev) 2026-12-27:** same-tenant verify/detach service correction, missing-only/lockfile-preserving plugin installs, measured bundle ceilings | Lazy tenant-admin canvas + list, single safe graph DTO, deterministic mapper, explicit bind/verify/detach, 19 plugin tests | Frontend typecheck, production build and bundle gates pass; authenticated live endpoint/vendor smoke remains pending |
| **3 — Identity expand/migrate (implemented dev)** | Added binding/target `project_id`, Core-owned backfill, composite FKs, compatibility triggers/RPCs and receipt v2 | Added repo/Edge-DB mappings + downmigrations, service-led backfill and provider/sync updates; repo unassign preserves resources | Contract tests pass; live row-completeness/backfill and legacy compile verification pending |
| **4 — Nullable content scope (implemented dev)** | Added nullable columns, restrictive FKs, scope triggers/assignment RPC, project content controls and projected-object inheritance | Dedicated-model projections updated separately in Phase 6 | Static/contract tests pass; live existing-row/RLS/grant/reference verification pending; no shared-DB claim |
| **5 — Project hooks and lifecycle (implemented dev)** | Wired both targets, docs/lint, non-destructive archive/restore and evidence-led delete saga | Added PluraDash section and read-only lifecycle decisions | Hook lint/build and failure/timeout tests pass; PAT backfill/`--check` and live saga verification pending |
| **6 — Project-aware Edge-DB design (implemented dev: dedicated DB/model)** | Added projectId outbox envelopes and old/new scope-move events | Added per-project registry/D1 migrations, dedicated reconcile, runtime 0.2.0 pins and compiler updates | **32 plugin tests** include two-project/two-tenant fixtures; live isolation/enablement verification pending |
| **7 — R2 follow-on (implemented dev)** | Added generic external-delete/blob contract and runtime 0.2.0; customer/BIPS surfaces remain separate | Added `pluradash.cf_r2`, ownership registry, dedicated credential, target arrays, registration/bind/delete and R2 adapter | **6 provider + 9 runtime tests** pass; real Cloudflare and external Worker gate in §9 remains open |

### Phase 0 — Reconciler hardening (implemented dev; live gate open)

- `plugins/pluradash/api/edgeSyncConsumer.ts` now validates Edge-DB/message tenant
  ownership at every handler, selects `tenant_id` in queued registry reads, and
  applies both query predicates and defense-in-depth row checks.
- Entity and grant events verify entry ownership before reading or mirroring.
  Direct and queued reconcile grant reads use `.eq('tenant_id', msg.tenantId)`.
- Global schemas are read only when referenced by the tenant's published pages;
  arbitrary global-schema events and bulk global reads are not allowed.
- Postgres/D1 read failures fail closed without a write batch. Reconcile inventories
  pages, objects and schemas, then prunes stale or previously leaked rows only in
  the verified target database. Sub-tenant purges also include tenant predicates.
- `plugins/pluradash/tests/edgeSyncTenantIsolation.test.ts` adds **13 passing tests**
  for direct/queued two-tenant/two-project isolation, forged events, global references,
  row ownership drift, source/inventory failures, stale cleanup and scope moves.
- The actual combined PluraDash suite is **34/34 passing in 7 files**. Its Vitest
  config now has an explicit plugin root and raw-SQL loader; an earlier command
  without that root was running the root UI suite and was not valid plugin evidence.
- Focused local B1–B4 tests pass **63/63**. Full Core tests pass **941/941** before
  and after build; root UI **23/23**, frontend/edge-runtime typechecks, production
  build, and local API startup/unauthenticated **401** smoke also pass.
- `@specy/edge-runtime@0.2.0` packs, then
  installs from its tarball in a clean external directory and completes a Wrangler
  **dry-run build**. This is not a registry publication or deployed-Worker test.
- **Gate remains open:** no live Supabase migration/RLS run, real GitHub flow, npm
  publication or deployed customer Worker has completed. The owner explicitly
  approved starting Phases 1 and 3–7 without waiting for this baseline; this is
  not recorded as a passed gate.

### Phase 2 — PluraDash bindings flowchart (implemented dev)

Phase 2 was implemented independently of the later Core `public.projects`
migration and originally used `workspace_repos.id` as `projectKey`. The version-2
DTO now canonicalizes Core project UUIDs with legacy repository fallback; the
mapper accepts both without a layout rewrite. Live rollout still requires the
Phase-0 external baseline, notwithstanding the owner's development-gate override.

**User surface and lazy loading**

- Route: `/plugins/pluradash/bindings`, linked in the PluraDash sidebar and view
  selector. The page requires own-workspace project read capability;
  API authorization remains authoritative.
- `src/index.tsx` lazy-loads `BindingsFlowchartPage`; the page separately
  lazy-loads `BindingsFlowchart` only when Canvas view is selected.
- `@xyflow/react` v12.12.1 and its stylesheet are reachable only through the
  lazy canvas component and its child card/edge renderers. No dagre/elkjs or
  other layout engine was added.
- Narrow viewports default to the list. Canvas and list share the same DTO and
  inspector; a canvas error boundary falls back to the list.

**Read model and safety**

- `GET /api/plugin/pluradash/bindings-graph` returns one versioned DTO with
  workspace content counts, projects, bindings, deploy targets, unbound Edge-DBs,
  cached provider health, warnings and truncation state.
- Root tenant admins are limited to their own workspace; root console
  super-admins may select a tenant. Legacy and sub-tenant sessions receive 403.
- Core services use bounded pagination. Provider `describeBindings`,
  `describeTargets` and optional `describeProjects` run once per provider batch.
  Health comes only from `binding_provider_health`; no health probe, verification,
  deploy resolution, Cloudflare or GitHub call occurs in the GET (BD-9).
- The pure assembler rechecks tenant ownership and emits generic German status
  messages. It excludes `config_json`, `target_config`, `secret_ref`, tokens and
  raw vendor errors (BD-2). `receiptDrift: null` means “not evaluated”; the GET
  does not invent a receipt result.
- `api/routes/bindingsGraphDto.ts` and `buildBindingsFlowGraph.ts` are pure and
  deterministic. The mapper sorts all collections, uses encoded node IDs and
  assigns stable four-column coordinates without DOM, time or randomness.

**Explicit mutations**

- Dragging is limited to unbound resource → project. It only opens the bind
  dialog; invalid drops show German guidance, including the exclusive-D1 rule.
- `POST /edge-db/bind` now accepts an optional `resourceId`, preventing a drag
  from binding a different Edge-DB. Existing callers that omit it are unchanged.
- Verify and detach are separate explicit routes under `/bindings-graph` and
  require a reason for detach. Core's service enforces the project capability
  matrix; `/api/admin/bindings` remains super-admin-only.
- Detach remains terminal Core history and does not delete external
  infrastructure. No mutation occurs in the mapper or React Flow component.

**Initial Phase-2 bundle measurement** (current totals are in §10A)

- Production build: canvas **180,061 bytes** (58.22 kB gzip), page/list
  **18,141 bytes** (5.73 kB gzip), canvas CSS **16.45 kB** (2.80 kB gzip).
- Eager chunk: **1,118,234 bytes**, below the unchanged 1,150,000-byte ceiling.
- Total JS: **3,945,185 bytes**. The total ceiling was explicitly adjusted from
  3,770,000 to 4,000,000 for the measured 198,202-byte lazy feature addition;
  main and largest-lazy ceilings were not raised.
- New dedicated canvas ceiling: **200,000 bytes**, plus a test asserting no
  `react-flow__`, `@xyflow` or `ReactFlowProvider` marker in the eager chunk.

**Supporting Core build correction**

`prebuild` previously reinstalled every plugin package and could downgrade
Core-provided Octokit versions or remove a newly declared plugin dependency.
`scripts/ensure-registry.mjs` and `scripts/install-plugins.mjs` now install only
missing packages, merge current manifest declarations, preserve Core's
lockfile, and keep `--no-save`. This keeps plugin dependencies plugin-owned and
makes subsequent builds deterministic.

**Verification and limits**

- Plugin suite: **34/34 passed** across mapper, DTO/redaction, RBAC, BD-9,
  connection guards, metadata/lazy wiring, canvas inspector, page/list actions,
  project mapping and dedicated project isolation. The earlier root-less Vitest
  invocation was corrected and is not counted as evidence.
- Core verification: frontend and edge-runtime typechecks passed; **941/941**
  Core tests and **23/23** root UI tests passed; production build and all bundle
  budget tests passed.
- `npm run typecheck:api` still reports **72 older unrelated metadata/plugin
  diagnostics**. New graph files and new route metadata have no diagnostics.
- `npm run test:perf` passed (**1/1**: FCP 604 ms, LCP 860 ms, JS 313 KB).
  Dev smoke returned **401** for an unauthenticated graph GET and **HTTP 200**
  for the flowchart SPA route.
- Not verified with an authenticated live tenant: real Supabase reads, Cloudflare
  D1 verification, GitHub/Octokit and deployed customer Worker. No live vendor
  call is required or permitted by the graph GET itself.

Each phase needs its own change record. Implemented contracts move from this
plan into the matching topical `/specs` folder and indexes. Plugin implementation
and its documentation remain in the PluraDash repository.

---

## 10A. Implementation status (2026-12-27)

All phases now have development implementations. This is **not** a claim that the
live rollout gates passed. The owner explicitly approved proceeding without
waiting for the Phase-0 live baseline; that approval is not recorded as a passed
baseline.

### Core

- `202612270001_core_projects_foundation.sql`: projects, audit/lifecycle evidence,
  root RBAC, guarded metadata RPCs and RLS.
- `202612270002_project_identity_content_scope.sql`: Core-only identity backfill,
  compatibility mapping, restrictive composite FKs, nullable content scope and
  reference/projected-object triggers.
- `202612270003_project_lifecycle.sql`: archive/restore, operation ledger,
  preflight and transactional final delete.
- `202612270004_project_edge_sync_scope.sql`: projectId envelopes and old/new
  scope-move events.
- `api/lib/project*.ts`, `api/routes/projects.ts`: capabilities, safe DTOs,
  project/binding/target/content/deploy/lifecycle services and routes.
- Lazy `/projects` and `/projects/:projectId` pages plus capability-gated
  navigation and `ProjectSections` error isolation.
- Receipt/compiler version 2 with mandatory Core `projectId`; version-1 receipts
  fail closed.

### PluraDash (separate repository)

- Migrations 041–043 + guarded downmigrations for repo mapping, dedicated project
  Edge-DBs and R2 ownership.
- Service-led repo/Edge-DB mapping, project-first bind/provision flows, dedicated
  reconcile and scope-move handling, and repo unassign without resource detach.
- `pluradash.cf_r2`, dedicated R2 credential, registration/bind/delete routes,
  deterministic customer `r2_buckets` and edge-runtime `0.2.0` D1/R2 adapters.
- Version-2 graph DTO with Core project identity and D1/R2 resources, plus
  `projects.sections` and `projects.lifecycle` contributions.

### Local evidence

- **942/942 Core tests**, **43/43 plugin tests in 9 files**, **25/25 root UI tests**.
- **54/54 focused project/provider/runtime tests**; edge-runtime **9/9**, repeated
  successfully three times. D1 provider **6/6**, R2 provider **6/6**, Core project
  and lifecycle **7/7**.
- Frontend and edge-runtime typechecks pass. `typecheck:api` retains the original
  **72 unrelated** metadata/plugin diagnostics; new Core files are clean.
- Production build and every bundle-budget test pass. Total JS **3,973,563 /
  4,000,000 bytes**; eager main **1,123,877 / 1,150,000 bytes**; React Flow canvas
  **180,104 / 200,000 bytes**. No budget was raised for this implementation.
- Hook lint passes with **32 targets**. `hooks:sync` and `--check` remain blocked
  by the missing Supabase PAT and are not claimed as successful.

### Follow-up corrections (same day)

- Live schema validation identified `pages.sub_tenant_id` as nonexistent in Core.
  The consumer no longer selects it and projects workspace-root `NULL` into D1.
  Grant reads are batched at 100 entry IDs, and source errors now distinguish
  missing columns, permissions and oversized requests without leaking vendor data.
- Project slugs auto-generate from names with German-aware normalization and
  deterministic unique suffixes; manual edits override automation.
- Active/archived project tabs are separate. Archived projects, their edges and
  project-owned unbound resources are excluded from topology. Restore and
  hard-delete actions are visible on archived cards and the detail header.

### External gates still open

Live migration idempotency/RLS/RPC/concurrency checks, authenticated two-workspace
and two-project vendor flows, real GitHub deploy, PAT hook backfill/check, npm
publication or approved mirror, clean external install/build/**deploy**, real R2
credential/bucket verification, and deployed customer-Worker allowed/denied calls
remain pending. The manual runbook below is still required before production
rollout.

## 11. Automated verification plan

### Core unit/static tests

- Migration registration, idempotency, dependency order, composite FKs, partial
  indexes, RPC privileges, fixed `search_path`, and repair-tail ordering.
- Project slug/name/legacy-key validation and idempotent backfill mapping.
- Capability matrix for tenant admin, each permission tag, root member without
  tags, global admin, super-admin, support grant, expired/revoked grant, and
  sub-tenant session.
- Legacy-key and project-ID compatibility wrappers; ambiguous/orphan backfill
  fails without writes.
- Binding handle/exclusive-resource uniqueness after identity migration.
- Content scope integrity: shared/project/global rows, cross-project schema
  references, projected objects, forms answers derived through forms, and
  restrictive delete behavior.
- Safe DTO redaction and German error mapping.
- Hook registration, namespace, dispatch, timeout, duplicate section,
  ErrorBoundary, fail-closed lifecycle decisions, and no unregistered literals.
- Compiler determinism, project identity in receipts, stale receipt rejection,
  legacy repository compatibility, and exact-SHA production verification.

### UI tests

- Project list/detail rendering by capability; tenant-admin actions versus
  read-only/delegated roles; workspace switching; archived state.
- Plugin section filtering, failing-section isolation, and refresh behavior.
- Verify/detach/archive/delete confirmations and safe error display.
- Lazy-route bundle budgets.

### Live Postgres tests (`npm run test:postgres`)

Use a disposable staging project/schema, never production data:

- Apply migrations twice and run backfill twice; compare row counts and audit.
- Exercise real RLS with representative JWT claims and live/revoked/expired
  support grants.
- Attempt cross-tenant project/content/binding assignment through both
  service-role RPCs and direct PostgREST; all must fail.
- Verify concurrent handle/default-target/exclusive-resource claims.
- Verify archive/delete preflight under concurrent binding creation.
- Verify current content RLS, entry grants, object read paths, publish tokens,
  and sub-tenant isolation are unchanged when `project_id` is `NULL`.

### PluraDash/plugin tests

- Repo/project mapping and downmigration guards.
- Repo unassignment disables only its target and preserves unrelated bindings.
- D1 provider ownership checks and lifecycle generation fencing after the
  identity change.
- Two-tenant reconcile tests proving no cross-tenant pages, objects, schemas,
  grants, or policies are copied.
- R2 tests only in phase 7, including real HTTP boundaries and deterministic
  artifacts.

### Required local gates

Run the applicable suites from `.pi/skills/tests`: `npm run typecheck`,
`npm run typecheck:api`, `npm run typecheck:edge-runtime`, `npm test`,
`npm run test:ui`, `npx vitest run --config plugins/pluradash/vitest.config.ts`
for the plugin-owned flowchart suite, `npm run build` (including hook lint), and
focused migration, RBAC, compiler, and plugin tests. Run `npm run test:postgres` explicitly for all
migration/RLS/RPC phases. Record any pre-existing unrelated failures separately.

---

## 12. Manual testing runbook

Perform these steps in staging with two workspaces, two projects in Workspace A,
at least one tenant admin, one delegated root role, one plain root member, and
one sub-tenant/SSO identity.

1. **Baseline:** apply B1–B4 Core/plugin migrations; run the reconciler
   regression with grants in both workspaces; verify no cross-tenant D1 rows.
   Complete a real D1 dev push and production deploy with a valid receipt.
2. **Project foundation:** create Workspace A projects `Website` and `Portal`.
   Confirm Workspace B cannot list or mutate them and the sub-tenant identity
   receives no console project administration.
3. **RBAC:** as tenant admin, grant only `projects.read` and
   `projects.resources.read` to a custom root role. Confirm that role cannot
   create, verify, detach, deploy, archive, or delete. Add each capability
   separately and verify the server, not just the UI, enforces it. Revoke a
   support grant and confirm access stops immediately.
4. **Identity backfill:** run Core and PluraDash backfills twice. Confirm one
   stable project per legacy binding/target key, valid repo mapping, no orphans,
   no duplicate audit effects, and unchanged legacy repository compilation.
5. **Multi-plugin anchor:** attach D1 and a second provider to `Website`, then
   attach a different D1/resource to `Portal`. Verify handles and exclusive
   resources cannot collide. Remove the GitHub assignment from `Website` and
   confirm its unrelated bindings remain live and the deploy target alone is
   disabled.
6. **Content scope:** create a shared page/schema/object/form and project-owned
   variants. Confirm existing rows stayed shared, Project A content cannot use
   Project B’s schema, forms answers inherit the form scope, current entry
   grants/read paths still work, and deleting/archiving does not silently share
   project-owned content.
7. **Lifecycle:** archive `Portal`; confirm compilation/new writes are blocked,
   resources are not detached, and restore requires fresh verification. Attempt
   hard delete with a live binding, an unknown provider, and a failing lifecycle
   hook; every attempt must fail closed. Test explicit detach versus confirmed
   external deletion separately.
8. **Hooks/UI:** verify PluraDash sections appear only with the required
   capability, one broken section does not crash the page, resource badges are
   sanitized, and `hooks:sync --lint/--check` plus the production build pass.
9. **R2 only after phase 7 is approved:** verify a real bucket, failed initial
   verification inserts nothing, cross-tenant buckets are denied, Wrangler output
   is deterministic, and allowed/denied operations work in a deployed customer
   Worker.
10. **External package clean-room test:** in a temporary directory outside the
    monorepo, install the generated customer dependencies, build with Wrangler,
    and deploy a real Worker. Do not rely on the root workspace symlink.
11. **Flowchart:** as a user with project read capability, open `/plugins/pluradash/bindings` and
    verify one graph GET per load, German labels, canvas
    zoom/pan/minimap, list fallback on a narrow viewport, and no React Flow
    request before Canvas is selected. Drag an unbound Edge-DB to a project and
    confirm the dialog submits its `resourceId`, project and handle through the
    explicit bind route. Attempt binding→project and exclusive→second-project
    drops and confirm German refusal hints. Verify and reason-detach through the
    inspector, then confirm the DTO refreshes without per-node requests or live
    vendor calls. Test cross-tenant and sub-tenant 403 responses and inspect the
    response for `config_json`, `target_config`, `secret_ref` and tokens.
12. **REMINDER — publish the edge-runtime npm package before attempting the
    clean-room test in step 10 and before calling the external-worker test
    complete:** `@specy/edge-runtime@0.2.0` (D1 + R2 adapters) is
    currently only a local workspace and returns npm `E404`. Run
    `npm pack --workspace @specy/edge-runtime --dry-run`, then publish it with
    `npm publish --workspace @specy/edge-runtime --access public` (if public
    publication is intended) or supply the exact artifact through the approved
    private registry/mirror. Verify `npm view @specy/edge-runtime@0.2.0 version`
    and a clean external `npm install @specy/edge-runtime@0.2.0`. Never overwrite
    an already published artifact; later breaking changes require a new version.

---

## 13. Expected implementation files

### Core — added

- Ordered migration(s) for projects, audit/lifecycle evidence, RBAC helper,
  binding identity expansion, and nullable content scope.
- `api/lib/projectTypes.ts`, `api/lib/projectHooks.ts`,
  `api/lib/projectService.ts`, `api/lib/projectAuthz.ts`, and lifecycle workflow
  modules as needed.
- `api/routes/projects.ts` and `src/services/projectService.ts`.
- `src/pages/Projects.tsx`, `src/pages/ProjectDetail.tsx`, and focused UI/hook
  components.
- Core and live-Postgres tests for schema, RBAC, identity, content scope,
  lifecycle, and hooks.

### Core — changed

- `api/index.ts`, `api/lib/bindingService.ts`, `api/lib/bindingCompiler.ts`,
  `api/lib/bindingHooks.ts`, `api/lib/deployTargetHooks.ts`,
  `api/lib/bindingValidation.ts`, and existing admin DTO mappers.
- Content services/routes/RPCs for `pages`, `forms`, `page_schemas`, and
  `objects`, plus dependent projection/validation code found in the audit.
- `src/App.tsx`, workspace navigation, content editors, and lazy-bundle fixtures.
- `scripts/lib/migration-order.mjs`, hook registry annotations/docs, package
  runtime version/compiler pins when required, and topical specs/indexes.

### PluraDash — separate repository

- Next plugin migration plus matching downmigration for `workspace_repos`
  project mapping and any provider-owned lifecycle state.
- Repo/project backfill service, GitHub target/provider adaptations,
  `edgeDb.ts`, sync compiler/consumer, and lifecycle changes.
- Project sections/lifecycle handlers and `plugin.json` metadata.
- Phase-7-only `api/bindings/cfR2Provider.ts`, R2 lifecycle/config/tests/docs.
- Plugin change records and authoritative plugin specs.

---

## 14. Impact analysis

- **Database:** additive Core project/audit/RBAC structures, expand/contract
  binding identity FKs, and nullable content columns. High-risk points are
  backfill completeness, composite tenant integrity, existing RLS policies,
  dependent projections, and restrictive deletion. No live migration has been
  run for this plan.
- **Runtime:** new tenant project APIs/UI, capability checks, lifecycle saga,
  and two build-time hook dispatchers. Existing super-admin overview remains.
  External side effects require idempotency and write-after-confirm.
- **API:** new project/resource routes and eventually versioned binding/receipt
  contracts. Raw configuration and secrets remain excluded. Legacy wrappers are
  temporary and audited.
- **Edge sync:** no multi-project behavior is enabled by phases 1–5. A separate
  project-aware outbox/D1/runtime design is mandatory before enablement.
- **Deployment state:** no new BIPS component or tenant `deployment_state` rows
  are proposed. Customer project rows are runtime data, not Worker deployment
  components.
- **EUPL/plugin boundary:** Core contains no Cloudflare/D1/R2/GitHub vendor
  implementation and no plugin SQL. PluraDash integrations use documented Core
  hooks/APIs and remain in the separate plugin repository.
- **Package rollout:** external customer builds require a published/mirrored
  `@specy/edge-runtime` artifact; the local workspace link is insufficient.

---

## 15. Explicit non-goals for the initial implementation

- Multi-project sharing of one Edge-DB.
- Automatic assignment of existing content to repo-derived projects.
- Project-based replacement for tenant/sub-tenant/entry-grant authorization.
- Automatic external infrastructure deletion on archive, detach, or repo
  unassignment.
- A parallel project role/membership system.
- Public slug/routing uniqueness redesign.
- A duplicate custom-domain registry.
- Native Pi-Durable bindings without a separately versioned binding kind and
  compiler/runtime contract.
- R2 implementation in the same initial Core migration.

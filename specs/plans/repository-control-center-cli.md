# Project Control Center — Specy Console and `@specy/cli`

> **Historical design snapshot — superseded baseline and phase labels.** This plan is retained for its original Control Center design. Current command/option reference: [`../agents/AGENT-DEV-README.md`](../agents/AGENT-DEV-README.md). Current producer contract: [`../agents/producer-cli.md`](../agents/producer-cli.md). Current status and open gates: [`specy-runtime-specy-cli.md`](specy-runtime-specy-cli.md). Its 67-test baseline, manually maintained Field Notes configuration, and pending aggregate/pilot labels are not current; aggregate sync and authenticated Field Notes acceptance have since been implemented and verified.
> **Related:** [Deploy runtime](../architecture/deploy-runtime.md), [Producer CLI](../agents/producer-cli.md), [Core Projects](../platform/core-projects.md).

## 1. Purpose and shared spine

Create **one Core Project Control Center** used by both the Specy Console and `@specy/cli`. The CLI mirrors the Console in a terminal; it does not implement a second authorization or project model.

```text
Account / Profile (dev | production)
  └── Workspace (explicit membership + token switch)
        └── Authorized Project ◄── Core project_access_grants enforced here
              ├── 1. Access Control
              │     read / content.manage / resources.manage / deploy
              ├── 2. Content Scope
              │     assigned schemas, attached specs, frontend/revalidation,
              │     collections and Objects; explicit workspace-shared references
              ├── 3. Resource Bindings
              │     Edge-DB D1 + R2 buckets + deploy targets bound to THIS project
              └── 4. Compile & Deploy
                    active-project specy.bindings.json → bundle → approval
                    → pluracon-workers
```

Every project in every workspace exposes the same control surface. A repository may manage one project such as `fieldnotes-dev`, several authorized projects, or reusable project templates. The Console and CLI consume the same Core DTOs and mutation endpoints, so access decisions are made once in Core.

The existing trusted-producer deployment flow remains separate from repository synchronization and retains its approval boundary.

---

## 2. Historical baseline and gaps (superseded)

- `@specy/cli` 0.1.0 includes profiles, scoped credentials, verified navigation, unified Clack/JSON configuration, project bindings/templates, native App archive validation, and resumable content sync. Its suite passes **67/67 tests**, including real ConPTY parity, independent two-project templates, App manifest/blob-hash adversaries, 500-file/10 MiB batching, stale-head denial, and commit-failure compensation. These prove the dev integration, not live Supabase/R2/GitHub behavior. No version upgrade is planned.
- The external `fieldnotes-dev` demo has manually maintained `.specy/config.json`, schema/spec snapshots, and revalidation notes. It has no CLI-generated `.specy/cli/` state or root `specy.bindings.json`. Its installed CLI tarball is older than the current source, and its package files already contain uncommitted local-tarball changes that must be preserved.
- Core already has projects, project bindings, deploy targets, content inventory/assignment, schema/spec/frontend/revalidation APIs, Object APIs, and PluraDash Edge-DB/R2 routes.
- Phase 1 adds dev-implemented `access_mode`, `project_access_grants`, accessible-project filtering, and the authorized workspace catalog. Live migration and disposable multi-tenant proof remain open; the CLI consumes these Core decisions rather than implementing its own grant model.
- Root `specy.bindings.json` and `.specy/generated/*` are currently compile outputs. Repository synchronization must not acquire their `projects.deploy` and target-policy requirements.
- Live read-only discovery confirmed different trusted Supabase issuers for `console.pluracon.org` and `specy-dev.jay-rathjen55.workers.dev`. The development Blog manifest currently reports revalidation as disabled.
- The current production build measures **3,976,420 bytes** of JavaScript after the Terser pass and lazy Control Center panel. This is below the **4,100,000-byte owner ceiling**, leaving **123,580 bytes** of headroom and preserving the previous 123,522-byte baseline by 58 bytes. The operational bundle budget remains **4,096,000 bytes**; no ceiling increase is permitted.

---

## 3. Requirements and non-goals

### Requirements

1. **Shared spine:** Console and CLI use the same Core Project Control Center APIs and hierarchy.
2. **Per-project access:** `access_mode = workspace | restricted`, explicit `project_access_grants`, and root-admin override enforced on every project route.
3. **Project-gated content:** assignment controls edit/pull access and the project’s present/future Edge-DB mirror scope. Workspace-shared items remain explicit references.
4. **Project-gated resources:** Edge-DB/R2 listing, provisioning, binding, verification, features, and sync status use the selected project’s authorization context.
5. **Mirrored UX:** `specy configure` and deterministic `--json` flags expose the same control surface for one or many projects and templates.
6. **Environment separation:** tracked design files contain no environment UUIDs, active-project selection, remote revisions, or credentials.
7. **Sync/compile separation:** repository export uses `projects.read`; only `specy compile` writes root bindings and generated deploy files.
8. **Safe collaboration:** integer concurrency, bounded expiring snapshots, opt-in live-content sync, and honest Git-visibility rules.
9. **Compatible builds:** exact pins apply to Specy-managed packages, while customer applications keep normal semver ranges and `package-lock.json` reproducibility.

### Non-goals

- No authorization logic reimplemented in the CLI.
- No claim that Git enforces Core project grants or per-folder read ACLs.
- No shared service-role key, shared login, or credentials in Git.
- No root binding or generated deploy file written by repository snapshot export.
- No automatic code execution, dependency installation, build, or deployment during pull.
- No blind whole-repository overwrite or claim of cross-project atomic transactions.
- No frontend budget increase or un-lazy-loaded Console control-center views.

---

## 4. Core Project Control Center contract

### 4.1 Access modes and capabilities

Each project has:

```text
access_mode IN ('workspace', 'restricted') DEFAULT 'workspace'
```

- **`workspace`** preserves current behavior for backward compatibility.
- **`restricted`** is opt-in for new Control Center projects and evaluates explicit `project_access_grants` for users and workspace roles.
- Root workspace admins retain full access in both modes.

| Capability | Control Center meaning |
|---|---|
| `projects.read` | Read project metadata, content scope, binding inventory, schemas/specs, and repository snapshots |
| `projects.content.manage` | Create/edit/assign schemas, attached specs, frontend/revalidation metadata, collections, and Objects |
| `projects.resources.manage` | Configure/verify Edge-DB, R2, other resource bindings, and deploy targets |
| `projects.deploy` | Compile and execute deployment operations, additionally subject to target policy such as the `support` claim |

Existing `projects.write` and `projects.resources.read` remain legacy compatibility inputs mapped by Core. The CLI never performs this mapping or evaluates grants itself; it displays the effective capabilities returned by Core.

For an inaccessible restricted project, Core returns **404** to avoid disclosing its existence. For a visible project where the user lacks the requested operation, Core returns **403**. Project C’s content and Edge-DB bindings follow the same rule.

### 4.2 One Control Center read model

Add `GET /api/projects/:projectId/control-center`, returning a safe, versioned DTO with:

```text
project + accessMode + effectiveCapabilities
contentScope: assigned schemas/specs/collections/Objects + explicit shared references
resources: current bindings + deploy targets + safe readiness
repository: protocolVersion + integer revisions + snapshot capabilities
compile: active target/readiness only; no compile is performed by this GET
```

The Console and CLI both consume this DTO and the same granular mutation routes. Core owns the underlying `ProjectControlCenterService`; neither frontend duplicates access logic.

### 4.3 Enforcement coverage

Effective per-project grants are enforced identically on:

- `GET /api/projects` and project detail/control-center routes.
- Content inventory, assignment, schema/collection/Object mutations scoped to the project.
- Repository export and repository snapshots.
- Edge-DB/R2 listing, available resources, provisioning, binding, verification, features, and sync status.
- Deploy-target discovery/configuration and compile/deployment routes.

Admin routes for granting access use the same Core service as the Console and CLI. A UI-hidden project is never considered a security boundary.

### 4.4 Project as gatekeeper for content and Edge-DB

Assigning a schema, collection, or Object to a project controls:

1. Who can edit or pull it through that project.
2. Which content belongs to that project’s current and future project-scoped Edge-DB mirror/sync scope.

Workspace-shared schemas and Objects appear only as explicit read/reference entries. They are never silently mutated, claimed as project-owned, or copied into a project’s Edge-DB without an explicit assignment.

### 4.5 Compile and deploy remain a separate capability

Repository export never compiles and never requires `projects.deploy` or a target’s `support` policy. Only `specy compile` writes:

- Root `specy.bindings.json` for the active project.
- `.specy/generated/*` and compilation receipt metadata.

Compilation then continues through the existing bundle → review/approval → `pluracon-workers` flow.

---

## 5. Structural decisions

### D1 — Named profiles and isolated identities

New installations default to **`https://console.pluracon.org`**. The Workers.dev origin is an explicit **`dev`** profile. Each profile pins its own API origin, discovered/trusted issuer, OAuth client, user subject, workspace, and active project. Credential-store keys include profile and subject; tokens never enter Git or `.specy/` design files.

### D2 — Environment-agnostic Git files

Tracked files contain only environment-agnostic slugs, schemas, specs, binding requirements, frontend design, and templates. Remote UUIDs, active-project selection, base revisions, snapshot/receipt IDs, and resource mappings live in gitignored `.specy/cli/profiles/<profile>.json`.

Switching dev/production or two users switching projects must not dirty Git. Optional `.specy/env/` mappings containing real IDs are also gitignored; only non-secret `.example.json` files may be tracked.

### D3 — Repository sync is not deploy compile

The existing PluraDash `GET /apps`, `/sync/pull`, `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/archive`, `/sync/save`, and `/sync/push` endpoints export and synchronize the project-assigned App under `projects.read` (and `projects.content.manage` for save/push). They do not accept a deploy target, create a receipt, or write root bindings/generated files. `specy compile` remains the sole writer of those deploy artifacts.

### D4 — Git visibility is a separate boundary

`project_access_grants` governs Specy API, Console, CLI, and Edge-DB access. **Git does not enforce per-folder read ACLs.** If Project C must be invisible to a collaborator who clones Project A’s repository, Project C must live in a separate Git repository. Multi-project repositories are only for teams trusted to share all included design files.

### D5 — Freeze workspace-switch authentication before CLI navigation

- `GET /api/workspaces` lists only workspaces authorized for the current user.
- Interactive workspace switch validates active membership, switches the Core membership context, refreshes OAuth, and verifies the new JWT’s `tenant_id` before saving the selection.
- CI `POST /api/tokens/session` accepts an explicit `workspaceId`, validates active membership, and mints for that tenant. Invalid/inactive/cross-workspace IDs fail without falling back to another tenant.
- Console and CLI use the same flow. A saved workspace ID without a freshly verified token is not a valid switch.

### D6 — Integer concurrency, not timestamps

Use integer counters or opaque server ETags, never `expected_page_updated_at`/`expected_updated_at` strings:

- Schemas keep `definition_revision`.
- Ordinary pages gain an integer `content_version`, returned in DTOs and accepted as `expected_version` on update; new repository-sync mutations require it.
- Full Object PUT reuses the existing integer `objects.version` and `expected_version` contract; no duplicate counter is added.
- `patch_object` keeps its existing integer `expected_version`.
- Product/event aggregates keep their existing revision contracts.

Stale writes return `409` with the current integer version; no Postgres-versus-JavaScript timestamp precision comparison is involved.

### D7 — Bounded, expiring, opt-in snapshots

Repository snapshots use the **existing App limits and expiry unchanged**: 500 files/10 MiB per save batch, 2 MiB per production-snapshot file, and `PLURADASH_STAGING_TTL_HOURS` (default 24 hours) with the existing reaper. The default Connection mount and existing quota/catalog lifecycle apply. Do not introduce a second limit profile, metadata table, or expiry service; the older generic 40/16/32 MiB archive checks are not the App contract.

Design/spec export is the default. Live CMS collections and Objects require explicit `--include-collections` and `--include-objects` flags on both pull and push so high-churn edits do not flood Git with merge noise.

### D8 — Templates are requirements, not instances

Templates contain binding/deploy-target requirements and reusable design files, never project/resource IDs, receipts, base revisions, tokens, or secrets. Applying a template requires an authorized target project and an explicit binding map. Each resulting project keeps independent resources and integer revisions.

### D9 — Specy-managed exact pins only

`specy build` enforces exact versions only for **Specy-managed packages** identified by the compile package plan, such as `@specy/edge-runtime`. Customer dependencies such as Astro and Tailwind keep their existing semver ranges and are reproduced through `package-lock.json` with `npm ci --ignore-scripts`.

Specy-package changes require a reviewed diff; customer `package.json` ranges are not rewritten merely to satisfy the CLI. Build-environment scrubbing remains mandatory.

### D10 — Console budget and lazy loading

Console Project Control Center views are lazy-loaded and included in the measured **3,976,420-byte** production build. The **4,100,000-byte owner ceiling** remains unchanged and leaves **123,580 bytes** of headroom, while the operational test budget remains **4,096,000 bytes**. Main/lazy/flowchart budgets are retained; no budget increase is allowed.

---

## 6. Repository format and environment separation

### 6.1 Layout

```text
<project-root>/
├── specy.bindings.json                 # active-project compile output only
├── .specy/
│   ├── specy.json                      # TRACKED: workspace/project/template slug index
│   ├── projects/
│   │   └── <projectSlug>/
│   │       ├── project.json            # TRACKED: design + binding requirements
│   │       ├── schemas/<apiSlug>/      # TRACKED: definitions/specs/frontend design
│   │       ├── collections/<apiSlug>/  # OPTIONAL tracked content, explicit opt-in
│   │       └── objects/<objectSlug>.json
│   ├── templates/
│   │   └── <templateName>/
│   │       ├── template.json           # TRACKED: reusable requirements
│   │       ├── schemas/
│   │       ├── collections/
│   │       └── objects/
│   ├── cli/                            # GITIGNORED local environment and sync state
│   │   ├── profiles/<profile>.json     # URLs, UUID mappings, active project, revisions
│   │   ├── compile.json                # active-project receipt metadata
│   │   ├── sync-state.json             # per-profile/project base versions and resume state
│   │   └── cache/                      # expiring snapshots, never credentials
│   ├── env/*.example.json              # optional non-secret examples only
│   ├── config.json                     # legacy compatibility during migration
│   ├── .dev.vars                       # local secret, mode 0600, gitignored
│   └── .gitignore                      # must exclude cli/, real env files, and secrets
└── ...existing frontend source
```

### 6.2 Tracked workspace index

```json
{
  "manifestVersion": 1,
  "repositoryProtocolVersion": 1,
  "workspaceSlug": "fieldnotes",
  "projects": [
    { "slug": "fieldnotes", "path": "projects/fieldnotes/project.json" }
  ],
  "templates": [
    { "name": "fieldnotes-base", "path": "templates/fieldnotes-base/template.json" }
  ]
}
```

There is deliberately **no** `activeProjectSlug`, tenant UUID, project UUID, or remote revision in this file.

### 6.3 Tracked project design

```json
{
  "projectSlug": "fieldnotes",
  "bindingRequirements": [
    { "handle": "APP_DB", "kind": "sql", "providerKey": "pluradash.cf_d1", "required": true }
  ],
  "deployTargetRequirements": [
    { "publicTargetKey": "pluracon-workers", "isDefault": true }
  ],
  "schemas": [
    { "apiSlug": "blog", "path": "schemas/blog/schema.json" }
  ],
  "collections": [],
  "objects": []
}
```

### 6.4 Gitignored profile mapping

`.specy/cli/profiles/dev.json` holds the local mapping between design slugs and the development environment:

```json
{
  "profile": "dev",
  "apiUrl": "https://specy-dev.jay-rathjen55.workers.dev",
  "authIssuer": "<discovered-issuer>",
  "workspaceId": "<tenant-uuid>",
  "activeProjectSlug": "fieldnotes",
  "projectId": "<project-uuid>",
  "tenantId": "<tenant-uuid>",
  "resourceBindings": {
    "APP_DB": { "providerResourceId": "<opaque-resource-uuid>" }
  },
  "revisions": { "blog": 3, "example-object": 4 },
  "snapshotId": "<snapshot-uuid>",
  "receiptId": "<receipt-uuid>"
}
```

This file contains no access/refresh token or PAT; those remain in the OS credential store or environment. Production and another user receive different profile files, so environment switches do not modify tracked design files.

---

## 7. Console/CLI navigation and command contract

### 7.1 Unified menu

```text
Account: <profile> › Workspace: <workspace> › Project: <authorized-project>

  1. Connection, identity, and workspace switch
  2. Authorized projects
  3. Project templates
  4. Access Control (effective capabilities returned by Core)
  5. Content Scope (schemas/specs/collections/Objects/shared references)
  6. Resource Bindings (Edge-DB / R2 / deploy targets for this project)
  7. Repository Sync (read-scoped pull / diff / opt-in push)
  8. Frontend and revalidation
  9. Compile & Deploy (separate projects.deploy + target policy)
 10. Status / doctor
  0. Exit
```

The menu provides breadcrumbs, back/cancel, search/pagination, capability explanations, final mutation review, and no default “yes” for destructive actions. Non-TTY/CI never prompts.

### 7.2 Commands

| Workflow | Deterministic agent/CI form |
|---|---|
| Profiles | `specy profile list/create/use --name <name> --api-url <url> [--auth-issuer <url>]` |
| Identity | `specy auth login/logout/status --profile <name>` |
| Workspaces | `specy workspace list/use/current --profile <name> [--workspace <id>]` |
| Projects | `specy project list/use/current --workspace <id> [--project <id>] [--json]` |
| Access | `specy access show/grant/revoke --project <id> [--grantee <user-or-role>] [--capability <tag>]` |
| Templates | `specy templates list/show/apply --template <name> --project <id> [--binding-map <file>]` |
| Repository | `specy repo pull/status/diff/push --project <id> [--include-collections] [--include-objects] [--json]` |
| Bindings | `specy bindings list/available/configure/verify --project <id> [--provider <key>] [--resource <id>] [--handle <name>]` |
| Schemas/specs | `specy schemas list/pull/diff/create/update/push --project <id> --schema <apiSlug> [--file <path>] [--expected-revision <n>]` |
| Collections | `specy collections list/pull/create/update/push --project <id> --schema <apiSlug> [--include-collections] [--expected-version <n>]` |
| Objects | `specy objects list/pull/create/update/push --project <id> --object <slug> [--include-objects] [--expected-version <n>]` |
| Frontend | `specy frontend targets/revalidation --project <id> --schema <apiSlug> [--frontend-url <url>] [--endpoint <path>]` |
| Revalidation test | `specy revalidation test --project <id> --schema <apiSlug> --page <pageSlug> [--json]` |
| Compile/deploy | Existing `compile/build/upload-bundle/request-deploy/promote/rollback/retry/cancel/deploy` commands unchanged |

`repo pull` is read-only against Specy and excludes live collections/Objects by default. `repo push` requires the same explicit content flags plus `--apply` and `--yes` in non-interactive mode. Content mutation requires `projects.content.manage`; deployment additionally requires `projects.deploy` and target policy.

---

## 8. API and workflow design

### 8.1 Core API changes

| Area | Reuse or change |
|---|---|
| Workspace catalog | Add `GET /api/workspaces`, derived from existing authorized membership logic |
| Interactive switch | Reuse membership switch, then OAuth refresh and mandatory `tenant_id` verification |
| PAT switch | Extend `POST /api/tokens/session` with validated `workspaceId`; no silent default-tenant fallback |
| Control Center | Add aggregate `GET /api/projects/:projectId/control-center` and grant-admin routes shared by Console/CLI |
| Project access | Add `access_mode` and `project_access_grants`, with legacy workspace mode and root-admin override |
| Schema authoring | Add safe `GET /api/schemas/:slug/repository-export` and `POST /api/schemas` reusing `createPendingSchema()` |
| Repository snapshots | Reuse the existing PluraDash App sync/archive APIs and default Connection mount; expose the existing `workspace_repos.project_id` in `GET /apps`. No new snapshot route, table, hook, or migration |
| Content versions | Add integer `content_version` to ordinary pages, reuse `objects.version`, and accept `expected_version` on full updates (mandatory for repository sync) |
| Bindings/deploy | Reuse existing routes, now uniformly behind effective project grants |
| Compile/deploy | Reuse existing compile/receipt/bundle/approval/workflow contracts unchanged |

### 8.2 Existing App snapshot contract (use unchanged)

```text
GET  /api/plugin/pluradash/apps?tenantId=<workspace>
POST /api/plugin/pluradash/sync/pull
GET  /api/plugin/pluradash/sync/files
GET  /api/plugin/pluradash/sync/archive
GET  /api/plugin/pluradash/sync/status
GET  /api/plugin/pluradash/sync/changes
POST /api/plugin/pluradash/sync/save
POST /api/plugin/pluradash/sync/push
```

- Find the App through the existing `workspace_repos.project_id`, exposed additively in `GET /apps`. Existing RLS and project cardinality apply; no new App mapping or hook is created.
- Use the **default Connection mount** from `getDefaultMediaSourceMount()` / `resolvePrimaryMediaConfig()` and the existing App storage path. Do not hard-code a bucket or build another resolver.
- Reuse the existing manifest, `headCommitSha`/`baseCommitSha`, file hashes, `fileCount`/`totalBytes`, session ID, and `PLURADASH_STAGING_TTL_HOURS` (default 24 hours) with the existing reaper.
- Existing App routes enforce `projects.read`-equivalent App/RLS access, existing ignore rules, quota reservations, `tenant_storage_objects` accounting, and the 500-file/10 MiB save and 2 MiB production-file limits. No compile receipt, root `specy.bindings.json`, or `.specy/generated/*` is produced by pull/archive.
- Environment-specific IDs remain in the existing gitignored CLI profile. Do not add `environment.mapping.json`, provenance columns, or another metadata table.

CLI extraction reuses the existing App manifest/ZIP contract and verifies authorization, versions, paths, symlinks, duplicates, hashes, and secret canaries before writing. Existing files require diff/backup and confirmation. Nothing is executed.

### 8.3 Binding and template workflow

1. Select workspace and authorized project through Core.
2. Read current and available resources through the project Control Center DTO/adapter.
3. For Edge-DB, reuse PluraDash list/features/create/bind/manifest/sync routes; R2 follows through its existing routes.
4. Review handle, provider, target project, features, and effective capabilities before mutation.
5. Verify the resulting binding and update only the local environment mapping. Tracked design files retain binding requirements, not resource UUIDs.
6. For templates, map every requirement to a new or existing resource in the authorized target project. Never copy source-project resource IDs or credentials.

A user without access to Project C receives 403/404 for both Project C’s content and its Edge-DB/R2 bindings.

### 8.4 Schema, frontend, and revalidation sync

- Safe export works for pending and registered schemas and excludes registration codes, secret values, raw internal metadata, and unrelated tenant data.
- `POST /api/schemas` reuses `createPendingSchema()`; new schemas are then explicitly assigned to the selected project through content scope.
- Attached specs use existing spec create/update/attachment routes; frontend targets and system data use their existing routes.
- Definition updates require integer `expected_revision`; ordinary page/Object updates require integer `expected_version`.
- Revalidation secrets are generated/stored locally in mode-`0600` `.specy/.dev.vars` or an OS secret store and are never exported. Status returns metadata only.
- Frontend secret deployment retains the guided `npx wrangler secret put REVALIDATION_SECRET` handoff unless a separately authorized provider adapter is added.
- Revalidation tests return sanitized per-target results. Acknowledgement is not presented as proof of ISR, routing, or global propagation.

### 8.5 Collections, Objects, and multi-user sync

Live collections and Objects are excluded unless explicitly included on both pull and push. Each profile tracks its own base integer versions locally. The sync algorithm compares local base, local current, and remote current per project:

- Remote-only change → reviewed fast-forward.
- Local-only change → eligible push with `projects.content.manage`.
- Both changed → conflict; no automatic remote mutation.
- Unknown base → pull/rebase first.

Push ordering is bindings → schemas/specs → frontend → opted-in collections/Objects → optional compile. Partial failures produce completed/pending/failed reports and resumable idempotent state; no global rollback or cross-project atomicity is claimed.

Git visibility remains a separate decision: restricted Project C belongs in a separate Git repository if its design must be invisible to a collaborator.

---

## 9. Security and compatibility invariants

1. Core alone evaluates project access; Console and CLI only consume effective capabilities.
2. Workspace switch requires membership proof and a freshly verified target-tenant JWT.
3. Tracked design files contain no environment UUIDs, active-project selection, remote revisions, or credentials.
4. Repository export requires `projects.read`; compile requires `projects.deploy` plus target policy.
5. Root bindings and `.specy/generated/*` are written only by `specy compile`.
6. Git is never described as enforcing Core project grants or folder ACLs.
7. Snapshots use the existing App limits and default Connection mount, with the existing staging TTL and quota/catalog cleanup—no new migration or parallel storage implementation.
8. Live collections/Objects require explicit opt-in on pull and push.
9. Integer versions prevent stale writes; no timestamp-precision concurrency checks.
10. Secrets, registration codes, tokens, and raw provider configs never enter Git, snapshots, logs, or build environments.
11. Pull never executes code; deployment approval remains independent.
12. Console additions are lazy-loaded and fit below 4,100,000 bytes while preserving or increasing measured headroom.
13. Specy-managed packages are exactly pinned; customer applications retain lockfile-driven semver workflows.

---

## 10. Revised phased sequence

### Phase 1 — Core Project Control Center & Access Grants (foundation implemented in dev)

**Owners:** Specy Core + PluraDash.

**Implementation status:** the additive migration, shared read model, grant administration, workspace catalog/PAT switch, project-aware content and Edge-DB routes, schema export/create, and integer version checks are implemented with focused and full regression tests. Live migration and disposable multi-tenant proof remain gated.

**Deliverables:**

- `project_access_grants` and `access_mode` (`workspace` / `restricted`).
- Authorized workspace catalog and OAuth/PAT workspace-switch contract.
- Effective per-project grants across project list/detail, content scope/assignment, schema/collection/Object mutations, repository snapshots, Edge-DB/R2 bindings, and deploy-target routes.
- Integer version/revision concurrency on ordinary pages and Object PUT.
- Safe `repository-export` and `POST /api/schemas`.
- Shared Control Center DTO/service for Console and CLI.

**Exit proof:** a user with access to Projects A and B receives 403/404 on Project C’s metadata, content, and Edge-DB bindings through direct API calls. Legacy `workspace` projects remain unbroken.

### Phase 2 — CLI Profiles, Workspace/Project Navigation & TUI Foundation (implemented in dev 2026-12-30)

**Owner:** `plugins/specy-cli/`.

**Implementation status:** named production/dev profiles, scoped credentials, legacy fallback, repository-local ignored mappings, PAT/OAuth workspace verification, project navigation, unified Clack/JSON configuration, access commands, and Specy-only build validation are implemented. The Phase 2 baseline passed 42/42 tests, including real Windows DPAPI, real ConPTY parity, two-subject isolation, and real Git-clean switches; the combined suite now passes **67/67**. Live disposable-tenant and other-OS proof remain gated.

**Deliverables:**

- Named profiles with production default `console.pluracon.org` and explicit dev override.
- Per-profile+subject OS credential keys and verified workspace switching.
- Workspace list/use and project list/use navigation.
- Environment-agnostic tracked `.specy/` design versus gitignored `.specy/cli/profiles/<profile>.json`.
- Unified Clack `specy configure` menu with breadcrumbs/back/cancel and `--json` flag parity.
- Early build correction: exact validation for Specy-managed packages only, with customer semver ranges reproduced through `package-lock.json` and `npm ci --ignore-scripts`.

**Exit proof:** code-level evidence now covers two subjects and dev/prod profiles without cross-contamination, real ConPTY/non-TTY parity, Git-clean switches, and demo-package customer ranges with drifted Specy-pin rejection. Live two-user disposable-tenant proof, other-OS credential/TTY checks, and the full demo build remain Phase 5 gates.

### Phase 3 — Project Bindings (Edge-DB / R2) & Project Templates (implemented in dev 2026-12-30)

**Owners:** Core + PluraDash + CLI.

**Implementation status:** project-scoped CLI binding discovery/configuration/verification, Edge-DB and R2 adapters, explicit template binding maps, independent two-project materialization, shared-spec attachment authorization, and a lazy Console Control Center panel are implemented. The panel uses the same Control Center/App APIs and preserves legacy ProjectDetail fallback. The current Terser build measures **3,976,420 bytes**, leaving **123,580 bytes** of headroom.

**Deliverables:**

- CLI `bindings list/available/configure/verify` strictly scoped to the authorized project.
- Edge-DB create/features/bind/verify, then R2.
- Template list/show/apply with clean binding-requirement mapping and no copied instance IDs/secrets.
- Console Project Control Center using the same APIs, introduced only after measured bundle headroom is freed and views are lazy-loaded.

**Exit proof:** code-level tests apply one template to two projects with separate Edge-DB mappings and independent integer revisions, verify project-scoped routes and shared-spec authorization, and measure frontend JS at **3,976,420 bytes** below 4,100,000. Live restricted-project and Cloudflare proof remains Phase 5.

### Phase 4 — Project Content Sync (implemented in dev)

**Owners:** Core + PluraDash + CLI.

**Implementation status:** the custom Core snapshot destination was removed. Archive validation and ordinary page/Object sync now use the native PluraDash App transport, with root bindings and generated deploy files still compile-only. Aggregate event/product pages are reported pending and remain on their reviewed aggregate workflow for Phase 5.

**Deliverables:**

- `projects.read`-scoped App pull/status/files/archive with existing staging expiry, decoupled from `specy compile`.
- Schema/spec/frontend/revalidation pull/diff/push without secret leakage.
- Explicit opt-in, integer-versioned, resumable collections/Objects pull/push.
- Legacy `fieldnotes-dev` `.specy/config.json` compatibility import.

**Exit proof:** dev tests cover read-scoped design pull, native blob hashes, stale-write reports, mode-0600 local secrets, zero code execution during pull, and unchanged root bindings/generated files. Live non-deploy user/disposable-tenant proof remains Phase 5.

### Phase 4B — Use the existing App logic with Projects (implemented in dev; live proof open)

**Owners:** PluraDash + Core + CLI.

**As-built integration:**

1. **Custom shortcut removed.** `api/routes/repositorySnapshots.ts`, `api/lib/repositorySnapshots.ts`, `repositorySnapshotArchive.ts`, `repositorySnapshotExpiry.ts`, `migrations/202612300002_repository_snapshots.sql`, their registration/scheduled purge, and the custom tests were deleted. Unknown `/api/*` routes now return JSON 404 instead of the SPA. No replacement migration, hook target, provenance table, or `environment.mapping.json` was added.
2. **Existing App → Project mapping is authoritative.** `GET /api/plugin/pluradash/apps` now selects `project_id` and accepts an optional `projectId` filter authorized through `authorizeCoreProject(..., 'read')`. `resolveWorkspaceRepo()` enforces the existing mapping at one boundary: read for pull/files/status/changes/archive, `contentManage` for save/push, and `deploy` for production deploy. Unassigned legacy Apps retain workspace RLS.
3. **Default Connection mount is resolved in the existing storage module.** `resolveSyncStorageTarget()` uses `resolvePrimaryMediaConfig()` and requires a configured native R2 `MEDIA_BUCKET`; other default providers fail with `DEFAULT_MOUNT_UNSUPPORTED` rather than gaining a new adapter. New reservations use the actual default mount ID. One legacy `pluradash` catalog identity is conditionally reconciled before reservation; duplicates and non-empty mount moves without the bytes on the default mount fail closed, deletes cover both identities, and existing reservation rollback/release remains in force.
4. **Console uses the existing App workflow.** The lazy panel requires explicit live-content opt-in, then calls project-filtered `GET /apps`, non-destructive `/sync/pull`, `/sync/status`, and `/sync/archive`. It shows file count, compressed size, and staging expiry and downloads the App ZIP without exposing mount configuration or secrets.
5. **CLI uses the native manifest and commit protocol.** It verifies App identity/session, file sets, sizes, Git blob SHA-1 hashes, paths, symlinks, secret canaries, environment IDs, and staging expiry. Only allowed `.specy/` design is extracted; root bindings, generated output, and CLI state are ignored. Core Control Center/schema reads derive gitignored profile IDs, with ambiguous/truncated mappings rejected. Deterministic per-profile/project sessions isolate staging. Saves use 500-file/10 MiB batches; pushes use `strategy: 'strict'`, and local base hashes advance only after the App commit succeeds.

**Dev verification:** Core **1003/1003**, root UI **49/49**, PluraDash **121/121**, CLI **67/67**, production build/bundle budgets, lint **0 errors**, Worker smoke (removed route 404, unauthenticated Apps 401), real Chromium archive download with **0 browser errors**, and performance **1/1**. Storage tests exercise actual mount IDs, legacy reconciliation, duplicate/missing-byte denial, reservation finalize, and failure rollback/release. CLI tests cover batching, unconfirmed-pull prevention, stale heads, ambiguous mappings, and commit-failure base preservation.

**Exit proof:** the dev integration is green and the production build measures **3,976,420 bytes**, leaving **123,580 bytes** below the owner ceiling. Live default-mount/R2 quota and expiry, real GitHub archive/commit, restricted A/B/C access, and multi-user behavior remain Phase 5 gates; no live infrastructure was changed.

### Phase 5 — `fieldnotes-dev` Pilot & Multi-User Verification (`@specy/cli` 0.1.0)

**Owners:** Core + PluraDash + CLI.

**Deliverables:**

- Phase 4B is implemented in dev; prove the default mount, live quota/catalog expiry, restricted A/B/C access, and real App archive/commit behavior before rollout.
- Pilot on a `fieldnotes-dev` branch while preserving uncommitted tarball changes.
- Complete the reviewed aggregate event/product create/update sync workflow; ordinary collection sync must not treat aggregate pages as ordinary pages.
- Two users with different project grants, Edge-DB binding, Blog + product schemas, revalidation, and template instantiation onto a second project.
- Astro build with exact validation only for Specy-managed packages and lockfile-driven customer dependencies.
- Full `pluracon-workers` deploy regression and clean npm pack installation on Node 22 across Windows/macOS/Linux.

**Exit proof:** multi-user project isolation, demo acceptance checklist, frontend budget below 4.1 MB, clean-install verification, and full Core/CLI/PluraDash regression suites are green.

---

## 11. Required test matrix

| Area | Required evidence |
|---|---|
| Project access | A/B allowed and C denied across metadata, content, snapshots, Edge-DB/R2, and deploy routes; legacy workspace mode unchanged |
| Workspace switch | Authorized catalog only; OAuth refresh changes `tenant_id`; PAT `workspaceId` validation rejects inactive/cross-workspace IDs without fallback |
| Profile isolation | Dev/prod and two users never share tokens, issuers, client IDs, UUID mappings, or active projects |
| Git cleanliness | Switching profiles/projects/users produces no tracked-file diff; real environment files remain gitignored |
| Git visibility | Documentation and tests distinguish Core API denial from Git clone visibility; invisible Project C uses a separate repository |
| Sync vs compile | `projects.read` can export design without deploy/support; only compile writes root bindings/generated files |
| Snapshot bounds | Byte/entry/ratio limits, traversal/symlink/canary/hash failures, and 24-hour expiry all enforced |
| App/Connection storage | Project’s existing App and the default mount demonstrably used; existing app limits, quota/catalog cleanup, cross-project denial, and no custom snapshot table, prefix, migration, or direct-bucket shortcut |
| Live-content opt-in | Collections/Objects are absent by default and included only with explicit pull/push flags |
| Integer concurrency | Schema/page/Object stale writes return 409 with current integer version; no timestamp comparisons |
| Templates | One template configures two projects with different binding maps and independent revisions; no instance IDs/secrets copied |
| Revalidation | Secrets never appear in Git/export/logs; mode-0600 local storage and sanitized per-target results |
| Build | Specy-managed exact pins enforced; Astro/Tailwind ranges remain valid through package-lock and `npm ci --ignore-scripts` |
| Console budget | New views are lazy and total JS remains below 4,100,000 bytes while preserving or increasing measured headroom |
| Package/regression | Actual npm pack and clean Node 22 installation on Windows/macOS/Linux at version 0.1.0; existing producer approval regression remains green |

---

## 12. Rollout and definition of done

- Develop against disposable workspaces/projects; production metadata remains read-only until separately approved.
- Preserve the demo’s existing uncommitted package changes and legacy `.specy/config.json` until its import is migrated.
- Keep previous CLI and deployment paths available during rollout. Repository sync does not invent an automatic infrastructure rollback.
- Keep `@specy/cli` at **0.1.0 / protocol 1** throughout the rollout. No version upgrade is planned; publication decisions are separate from implementation.

The slice is complete when:

1. Console and CLI operate on the same Core Project Control Center APIs and hierarchy.
2. Restricted project grants protect content and Edge-DB/R2 resources on every route.
3. Tracked design files remain environment-agnostic and Git-clean across profile/project/user switches.
4. Repository sync is read-scoped and completely decoupled from compile/deploy.
5. Git visibility limitations are explicit and respected by repository layout.
6. Workspace switching is authenticated for both OAuth and PAT flows.
7. Integer concurrency, bounded 24-hour snapshots through authorized Apps/Connections, and opt-in live-content sync are proven.
8. The project’s existing App and default Connection mount are used through the existing sync API, with existing quota/catalog cleanup and no custom snapshot table, prefix, migration, or direct-bucket shortcut.
9. Templates configure multiple projects without copying instance state.
10. `fieldnotes-dev` builds with Specy-only exact-pin enforcement and passes multi-user/deployment regression.
11. Console and CLI remain below the 4,100,000-byte frontend ceiling and all release gates pass.

---

## 13. References

- [Producer CLI](../agents/producer-cli.md)
- [Deploy-Target Implementation](./deploy-target-bindings-implementation.md)
- [Deploy Execution Engine](../platform/deploy-execution-engine.md)
- [Core Projects](../platform/core-projects.md)
- [Project Resource Bindings](../platform/project-resource-bindings.md)
- [Frontend Integration Manifest](../agents/frontend-integration-manifest.md)
- [Schema Contracts](../features/schema-contracts.md)
- [Authentication and Authorization](../auth/authentication-authorization.md)
- CLI satellite: `plugins/specy-cli/`
- External demo baseline: `fieldnotes-dev/.specy/`

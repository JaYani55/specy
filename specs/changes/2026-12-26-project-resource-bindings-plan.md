# 2026-12-26 — Project Resource Bindings plan: code audit and revision

## Summary

Audited the proposed “Specy Bindings System, Super-Admin Overview & PluraDash
Edge-DB Wiring” draft against the current Core and PluraDash workspaces and
wrote a revised, implementation-ready plan. The revision preserves the
provider-agnostic goal but corrects assumptions about project identity,
Edge-DB cardinality, existing BIPS/deploy infrastructure, authorization,
health recovery, deletion semantics, migrations and admin UI paths.

Key decisions:

- Distinguish **Project Resource Bindings** from the existing Binding Intent &
  Provisioning System (BIPS).
- Use opaque `project_key = pluradash.workspace_repos.id::text`; no
  `public.projects` table exists or is introduced in the initial phases.
- Deny multi-project Edge-DB sharing with the current native mirror. Add
  provider-agnostic `provider_resource_id` + `resource_sharing` and a partial
  unique index enforcing one non-detached project binding per exclusive
  resource and tenant.
- Replace `core.octokit_git` / `deploy.paths` with plugin-owned
  `pluradash.github_app` / `bindings.deployTargets`.
- Require super-admin role + non-legacy `specy-console` audience + root scope
  on every new overview route.
- Keep health probes side-effect-free; recovery is explicit, bounded and
  verified per Edge-DB.
- Integrate opt-in compilation before the existing dev build and verify a
  compilation receipt before production merge. Do not invent a parallel R2
  tarball deploy flow or emit imports to the nonexistent
  `@specy/edge-runtime` package.
- Record pre-existing plan/code drift: the older Managed Edge-DB plan's
  workspace-delete and owner-transfer triggers are not present in plugin
  migrations 036–039 and are not assumed by the revised plan.

## Files Added

| File | Purpose |
|---|---|
| `specs/plans/project-resource-bindings.md` | Revised plan with 24 code-verified assumption findings, frozen decisions, revised schema/contracts, Core/PluraDash split, admin API/UI, lifecycle wiring, phases, invariants and test plan. |
| `specs/changes/2026-12-26-project-resource-bindings-plan.md` | This change record. |

## Files Changed

| File | Change |
|---|---|
| `specs/plans/README.md` | Registered the revised plan and summarized its major corrections and remaining prerequisites/non-goals. |

## Review follow-up — state-machine and merge hardening

A second design review identified four additional must-fix issues; the plan now
explicitly covers them:

1. **Detached terminality:** every non-teardown provider-status write excludes
   `status = 'detached'`, so later Edge-DB sync evidence cannot resurrect an
   operator-detached row or collide with a newer claimant.
2. **Handle history and live-collision safety:** handle uniqueness is partial
   (`WHERE status <> 'detached'`). Detached rows are immutable history;
   rebinding inserts a fresh `binding_id`, while a different live resource on
   the same handle returns 409 instead of being overwritten.
3. **Core-owned status/audit boundary:** PluraDash triggers no longer write
   Core tables directly. They call restricted Core-owned, generation-fenced
   RPCs that enforce detached terminality and write audit atomically.
   Worker-service backfills use the versioned Core service as well.
4. **Compiler-owned merge paths:** generated wrangler/output/receipt paths are
   excluded from user-tree 3-way diffs after hash/receipt verification and are
   always replaced deterministically, so stale sessions cannot delete or
   conflict on them.

The same revision batches `describeTargets()`/`describeProjects()` and adds
`projectLabel` fallback behavior, includes `pending` in overview counts,
forbids volatile timestamps/generations in artifact revisions, scrubs
unmanaged D1/secret baseline entries, adds explicit `sync_generation` /
`ready_generation` evidence columns, and specifies that failed initial D1
verification inserts no row and holds no exclusive slot.

## Second review follow-up — verification modes and routine sync

A further state-machine review produced these additional plan corrections:

- The Core status RPC now has explicit `provider_sync` and `explicit_verify`
  modes. Background work keeps strict generation fencing and deduplication.
  Explicit verification rejects detached/stale results but otherwise always
  records check/verify timestamps and a `verify` audit, and permits observed
  live drift or recovery in either direction.
- `beginVerification()` allocates a ticket on the same atomic operation counter
  without clearing ready evidence or demoting the row. `verifyBinding()` is a
  pure probe over the new narrow `BindingVerificationTarget`, so pre-insert
  creation no longer fabricates row IDs/status/timestamps.
- Ready invalidation is limited to lifecycle, schema migration, initial
  backfill, recovery and full reconcile from a non-ready state. Routine
  incremental syncs on an already-ready Edge-DB only advance the operation
  fence: no demotion, overview flicker, deploy block or per-publish audit pair.
  Actual failure and subsequent recovery remain audited.
- `describeProjects()` results are keyed by `${tenantId}:${projectKey}` to
  prevent cross-tenant label collisions for future slug-based project keys.

The final edits are documentation-only. Per reviewer instruction, no test
commands were run for this last revision.

## Impact Analysis

- **Database:** none in this documentation change. The plan proposes a future
  idempotent Core migration for project bindings, deploy targets, provider
  health cache and audit logging, plus a matching PluraDash migration and
  downmigration during implementation.
- **Runtime (Worker/API):** none in this documentation change. No routes,
  hooks, generated registries or provider behavior were modified.
- **API surface:** none in this documentation change. Future routes and the
  two build-time hook targets are specified only in the plan.
- **Plugins:** no plugin files were modified. All PluraDash implementation
  work identified by the plan remains assigned to the separate plugin
  repository.
- **Deployment state:** no new component or tenant binding rows are proposed
  for `public.deployment_state`; BIPS remains unchanged.

## Verification

- Searched Core and PluraDash for existing project/binding/deploy contracts,
  `public.projects`, `specy.bindings.json`, `@specy/edge-runtime`, provider
  registries and Actions-secret synchronization; confirmed their absence.
- Read the current Edge-DB schema/services/consumer/migrations, BIPS contract,
  hook registry/lint rules, auth guards, admin routes/pages, and PluraDash
  R2/Git sync/deploy implementation.
- Confirmed both Git working trees were clean before the documentation edit;
  no implementation tests were applicable to the plan itself.

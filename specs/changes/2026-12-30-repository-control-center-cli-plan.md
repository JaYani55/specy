# 2026-12-30 — Repository control-center CLI plan

## Summary

Inspected the `@specy/cli` satellite, its installed 0.1.0 artifact in the external `fieldnotes-dev` demo, the demo’s manually maintained `.specy/` files, relevant Core/PluraDash APIs, and live read-only OAuth/schema metadata.

Added `specs/plans/repository-control-center-cli.md`, a phased plan for evolving the CLI into a multi-user repository control center. It covers:

- A guided `specy configure` TUI with equivalent agent/CI flags.
- Named connection profiles with `https://console.pluracon.org` as production default and the Workers.dev origin as an explicit development profile.
- Per-profile credential isolation and shared-versus-local repository state.
- `projects.read`-scoped design snapshots decoupled from deployment compilation; `specy compile` remains the sole writer of root `specy.bindings.json` and `.specy/generated/*`.
- Edge-DB/R2 binding discovery and configuration.
- Schema, attached-spec, frontend-target, and revalidation synchronization without secret disclosure.
- Collection/page and Object authoring with optimistic three-way synchronization and resumable partial pushes.
- Legacy demo import, compatibility constraints, test gates, and a phased `fieldnotes-dev` pilot.

No implementation was started.

## Files Added

- `specs/plans/repository-control-center-cli.md` — proposed architecture, repository format, command contract, security invariants, API gaps, implementation phases, and acceptance matrix.
- `specs/changes/2026-12-30-repository-control-center-cli-plan.md` — this record.

## Files Changed

- `specs/plans/README.md` — registers the new active plan.
- `specs/agents/producer-cli.md` — links the current CLI contract to the related control-center plan.

## Impact Analysis

- **Database:** none. The plan identifies a possible future additive snapshot-metadata migration but adds no migration now.
- **Runtime:** none. No CLI, Core, PluraDash, or demo code was changed.
- **API surface:** none. The plan distinguishes existing reusable endpoints from proposed repository-export, schema-creation, snapshot, registration, and optimistic-concurrency contracts.
- **External demo:** no files were modified. Its pre-existing `package.json` and `package-lock.json` changes remain untouched.
- **Security:** no credential-store contents or secret values were read or documented. Live requests were limited to read-only public metadata/schema endpoints.

## Verification

- Current CLI baseline: **26/26 tests passed**.
- Live read-only discovery confirmed distinct trusted Supabase issuers for `console.pluracon.org` and the Workers.dev development origin.
- Live Blog manifest confirmed revalidation is currently disabled, consistent with the demo documentation.
- Installed demo CLI confirmed version 0.1.0 and an older help surface than the current source, supporting the plan’s explicit package-upgrade/reinstall gate.
- External demo and satellite worktrees were not reset or modified.

## Revision — Project hierarchy and reusable templates

Clarified that **Account/Workspace → Projects → Bindings → project logic** is the authoritative navigation and authorization hierarchy. The plan now requires:

- Workspace-first selection followed by an authorized project, with bindings and logic resolved only inside that project.
- An explicit Core extension for per-user project access because the current capability model is workspace-wide and `listProjects()` currently returns every workspace project after the workspace `read` check.
- Backward-compatible workspace mode plus restricted per-project grants enforced in list, detail, snapshot, binding, content, and mutation routes.
- Independent actual-project manifests and reusable templates containing requirements rather than project/resource IDs or credentials.
- Template application to multiple authorized target projects with explicit binding maps and independent content, revisions, and deployment histories.
- Active-project-only root `specy.bindings.json`; multi-project pulls write separate project directories and never invent an ambiguous root binding.

This remains a documentation-only revision. No code, migration, API, or external demo files were changed.

## Revision — Shared Project Control Center spine and five structural fixes

Replaced the earlier draft with the unified **Core Project Control Center** used by both Specy Console and `@specy/cli`, following the requested five-phase sequence. The CLI now mirrors Core rather than implementing separate access logic.

The five contradictions are addressed explicitly:

1. **Environment separation:** tracked `.specy/` files contain only environment-agnostic slugs, designs, specs, binding requirements, and templates. Tenant/project/resource/snapshot/receipt UUIDs, active-project selection, and base revisions move to gitignored `.specy/cli/profiles/<profile>.json`; environment switches must leave Git clean.
2. **Sync versus compile:** repository snapshots use `projects.read` and export design/read-only binding inventory only. `specy compile` alone writes root bindings and generated deploy files with `projects.deploy` and target policy.
3. **Git visibility:** documentation states that Core grants do not provide Git folder ACLs. Invisible projects require separate Git repositories; multi-project repos are only for teams trusted with all included design files.
4. **Workspace-switch auth:** Phase 1 freezes `GET /api/workspaces`, interactive membership switch plus OAuth refresh/`tenant_id` verification, and PAT `workspaceId` validation before CLI navigation is built.
5. **Concurrency and snapshot bounds:** timestamp guards are replaced by integer `content_version`/`expected_version` (while preserving schema and aggregate revisions). Snapshots have hard byte/entry/ratio caps and a 24-hour R2/metadata TTL; live collections/Objects require explicit opt-in flags on pull and push.

The plan also makes Project Control Center the gatekeeper for content assignment and Edge-DB mirror scope, requires identical enforcement on every project route, limits exact build pins to Specy-managed packages while preserving customer semver/lockfile workflows, and requires lazy Console views below the actual 4,100,000-byte frontend ceiling while preserving or increasing measured headroom. The final Terser build measures 3,976,478 bytes and leaves 123,522 bytes of headroom.

No implementation, migration, API change, or external demo modification was made.

## Implementation link

Phase 1 foundation is recorded in [`2026-12-30-project-control-center-foundation.md`](./2026-12-30-project-control-center-foundation.md).

**Storage correction:** Phase 4’s custom snapshot route/table/format is not accepted. The clarified Phase 4B uses the default Connection mount and existing App → Project sync/archive logic, with no new migration or parallel storage implementation. See [`2026-12-30-snapshot-apps-connections-correction.md`](./2026-12-30-snapshot-apps-connections-correction.md) before snapshot use.

Phase 2 is implemented in the independent CLI satellite and recorded in [`2026-12-30-cli-phase2-profiles-navigation.md`](../../plugins/specy-cli/specs/changes/2026-12-30-cli-phase2-profiles-navigation.md): named profiles, scoped credentials, verified workspace/project navigation, unified Clack/JSON configuration, access commands, and Specy-only build pins.

Phases 3–4 code is recorded in [`2026-12-30-repository-snapshots-content-sync.md`](./2026-12-30-repository-snapshots-content-sync.md) and [`2026-12-30-cli-phase3-4-bindings-repository-sync.md`](../../plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md): project bindings/templates, archive validation, ordinary page/Object sync, and the lazy Console panel. Regression passed: **1009/1009 Core**, **46/46 root UI**, **105/105 PluraDash**, **58/58 CLI**, production build, bundle budgets, performance, and real Chromium smoke. **These results do not prove storage integration; the direct-bucket destination remains unapproved pending Phase 4B.** Aggregate event/product sync, live tenant/R2 proof, other-OS checks, and the full demo pilot remain Phase 5 gates. `@specy/cli` stays at **0.1.0** with no version upgrade planned.

## Phase 4B implementation follow-up

Phase 4B is now implemented in dev and recorded in [`2026-12-30-app-native-repository-sync.md`](./2026-12-30-app-native-repository-sync.md). The custom route/table/format and migration were removed. Console and CLI use the existing App → Project mapping, default Connection mount, native manifest, quota/catalog lifecycle, and staging expiry. Current regression is **1003/1003 Core**, **49/49 root UI**, **121/121 PluraDash**, and **67/67 CLI**; the production build is **3,976,420 bytes** with **123,580 bytes** of owner headroom. Live default-mount/R2/GitHub and restricted multi-user proof, aggregate sync, other-OS checks, and the full demo pilot remain open.

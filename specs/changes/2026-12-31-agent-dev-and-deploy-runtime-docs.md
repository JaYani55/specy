# Agent developer guide and deploy-runtime documentation rework

## Summary

Added the complete human/agent CLI guide and the current deploy-runtime architecture contract, then reordered the knowledge base around them. The guide documents actual command parsing, every command group and option, repository design, producer deployment, registration links, ES256 runtime authentication, troubleshooting, and security boundaries. The architecture document separates Core control-plane orchestration, artifact/build contracts, execution-engine bindings, and customer runtimes, with explicit per-path controllability and trust requirements.

The audit also corrected stale status in the umbrella plan and current contracts, labeled older plan snapshots as historical, updated algorithm-scope wording, added the deployment migration map, and refreshed navigation so current guides precede superseded design history.

## Files Added

- `specs/agents/AGENT-DEV-README.md`
- `specs/architecture/deploy-runtime.md`
- `specs/changes/2026-12-31-agent-dev-and-deploy-runtime-docs.md`
- `plugins/specy-cli/AGENT-DEV-README.md` (identical package copy)
- `plugins/specy-cli/specs/changes/2026-12-31-agent-dev-readme.md`

## Files Changed

- `specs/README.md`, `specs/agents/README.md`, `specs/architecture/README.md`, `specs/architecture/system-overview.md`, `specs/platform/README.md`, and `specs/plans/README.md` — current-first navigation and historical labeling.
- `specs/agents/producer-cli.md` — guide link and new bootstrap/App/content/sub-tenant/registration/binding-sync command coverage.
- `specs/plans/specy-runtime-specy-cli.md` — implemented ES256 baseline, current Field Notes evidence, and completed/manual-test checklist status.
- `specs/plans/repository-control-center-cli.md` and `specs/plans/deploy-target-bindings-implementation.md` — historical banners and headings for superseded baselines, IDs, package versions, and verification labels.
- `specs/platform/core-projects.md` and `specs/platform/project-resource-bindings.md` — current rollout status and historical verification checkpoint labeling.
- `specs/platform/deploy-execution-engine.md` — current status and migration 004–009 contract map.
- `specs/agents/oauth-unified-authentication.md` — Core algorithm-agnostic versus Edge Runtime ES256-only scope.
- `specs/plugins/development.md` and `specs/agents/plugin-hooks.md` — artifact/build-profile boundary and architecture link.
- `specs/agents/r2-file-storage.md` — current Edge Runtime version.
- `plugins/specy-cli/package.json` and `plugins/specy-cli/README.md` — guide included in package files and current 91-test/140-file verification.
- Field Notes current documentation — verified origin, ES256 status, acceptance evidence, and gitignored manual handoff reference.

## Impact analysis

- **Database:** none.
- **Runtime:** no code behavior changed. The documents distinguish implemented ES256/Worker behavior from planned artifact/build profiles and additional deploy paths.
- **API surface:** no API change. The npm package additively includes `AGENT-DEV-README.md`; CLI version and protocol remain 0.1.0 / 1.
- **Documentation:** current contracts are indexed before historical design snapshots. Bearer invitation material remains only in gitignored Field Notes CLI state and is not copied into Core docs.

## Verification

- CLI `npm run pack:dry` passed: **140 files, 174.4 kB packed / 872.8 kB unpacked**, with `AGENT-DEV-README.md` confirmed in the tarball.
- Canonical guide and package copy are byte-identical.
- Documentation relative-link and trailing-whitespace checks passed for all added/changed documents.
- `git diff --check` passed in Core, CLI, PluraDash, and Field Notes repositories.
- Existing implementation evidence remains Core **1026/1026**, Edge Runtime **13/13**, PluraDash **137/137**, CLI **91/91**, root UI **49/49**, and Field Notes **16/16**, plus two complete sub-tenant browser acceptance flows.

# Producer CLI (`@specy/cli`)

**Status:** implemented and exercised in development as `@specy/cli` **0.1.0 / protocol 1**. The package includes profiles, scoped credentials, verified navigation, unified Clack/JSON configuration, project bindings/templates, native PluraDash App archive validation, resumable content sync, multi-module producer upload, deterministic recompilation, and Specy-generated runtime configuration. Its **91-test suite**, real ConPTY parity, independent two-project templates, App archive adversaries, repeated-compile checks, and package dry-run pass. The custom snapshot route/table/format was removed; Console and CLI use the default Connection mount and existing App → Project sync logic with no parallel storage implementation. No version upgrade is planned.

- Satellite: `plugins/specy-cli/` (separate `.git`, gitignored workspace convention)
- Package: `@specy/cli` 0.1.0, Node.js 22, MIT (separate work)
- Upstream repository URL: **owner-supplied; not present in this workspace**
- Core contract: [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md)
- Package guide: `plugins/specy-cli/README.md`
- Change records: `plugins/specy-cli/specs/changes/2026-12-29-cli-initial-package.md`, `plugins/specy-cli/specs/changes/2026-12-30-cli-phase2-profiles-navigation.md`, `plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md`, `plugins/specy-cli/specs/changes/2026-12-30-cli-app-native-repository-sync.md`, and `plugins/specy-cli/specs/changes/2026-12-30-cli-producer-multimodule-upload.md`, plus `plugins/specy-cli/specs/changes/2026-12-31-es256-compile-fixtures.md`
- Related plan: [Project Control Center](../plans/repository-control-center-cli.md) — shared Core spine for Console/CLI, project grants, environment-separated repository sync, bindings/templates, and multi-user workflows
- **Complete option guide:** [`AGENT-DEV-README.md`](AGENT-DEV-README.md) — installation, every command/option, repository design, producer deployment, registration links, troubleshooting, and security boundaries; also shipped in the npm tarball
- Producer architecture: [`producer-runtime-configuration.md`](producer-runtime-configuration.md)
- Pilot run and remaining blockers: [`fieldnotes-producer-pilot.md`](fieldnotes-producer-pilot.md)
- Implementation progress: **Phases 1–4B and the initial producer pilot are implemented in dev** — Core access/Control Center, CLI profiles, bindings/templates, native App archive validation, repository sync, multi-module upload, and receipt-hashed runtime configuration. Real compilation, deployment/readback, public content APIs, D1 verification, OAuth discovery, and authenticated community flows have been exercised with Edge Runtime 0.4.0 (ES256-only). The package stays at 0.1.0.

## 1. Boundary

The CLI follows `n8n-nodes-specy`: it is a separate work, not a Specy plugin. It has no `PluginDefinition`, hooks, plugin registry entries, migrations, binding intents, or plugin installer. It imports no Core source and communicates only through public HTTP APIs and versioned public contract test vectors.

Core owns target discovery, authorization, receipts, execution policy, checkpoints, and confirmation. The CLI never approves a deployment and never treats discovery as authorization.

## 2. Installation

The current pre-publication test path is `npm ci`, `npm run typecheck`, `npm test`, and `npm pack` inside `plugins/specy-cli/`, followed by installation of the generated tarball into a separate clean Node.js 22 project with `--ignore-scripts`. Only after an external release does the normal package install apply:

```bash
npm install --save-dev @specy/cli@0.1.0
npx specy --help
npx specy --version
```

CI pins the exact version and installs with scripts disabled. The package has no lifecycle scripts, auto-update, remote executable downloads, Cloudflare credentials, Supabase service-role key, or approval authority.

## 3. Profiles, auth, and environment separation

```bash
# New installations default to production / https://console.pluracon.org
npx specy auth login --profile production

# Explicit development profile
npx specy profile create \
  --name dev \
  --api-url https://specy-dev.jay-rathjen55.workers.dev \
  --auth-issuer https://<dev-project-ref>.supabase.co/auth/v1 \
  --use
npx specy auth login --profile dev

npx specy profile list
npx specy profile use --name production
npx specy auth status --profile production --json
```

`--auth-issuer` / `SPECY_AUTH_ISSUER` takes a full issuer base URL and must exactly match Core's advertised trusted issuer. Remote URLs require HTTPS; only loopback development permits HTTP. Interactive login uses OAuth 2.1 Authorization Code + PKCE, random `state`, S256, exact loopback callback validation, and OS-protected refresh-token storage. Access tokens remain in memory. Credential keys are isolated by profile + verified JWT subject; logout clears only the selected scope.

OS-user configuration contains connection data only. Workspace/project UUIDs, active slugs, resource mappings, revisions, snapshot IDs, and receipt IDs live in gitignored `.specy/cli/profiles/<profile>.json`, never in tracked design files or credential records. `.specy/.gitignore` must ignore `cli/`; otherwise local writes fail closed. Shared checkouts require distinct profile names per user, and cross-subject local profiles are rejected. Legacy `config.json` and unscoped credentials remain fallback during migration.

CI uses `SPECY_TOKEN`. PAT exchange calls `POST /api/tokens/session` with optional `workspaceId`; fresh `sub`/`tenant_id` claims and Core membership are verified. PATs inherit the user's authority and cannot repair missing claims or capabilities.

## 4. Commands

| Command | Contract |
|---|---|
| `profile list/create/use/current` | Manages named production/dev connection profiles. Production defaults to `https://console.pluracon.org`; development requires an explicit URL/issuer. |
| `configure [--json]` | Unified Clack Account → Workspace → Project menu with search/pagination/back/cancel and capability explanations. `--json` returns the same status deterministically and never prompts. |
| `workspace list/use/current` | Lists Core-authorized root workspaces. `use` verifies membership plus fresh PAT/OAuth target-tenant claims before saving and clears prior project state. |
| `project list` | `GET /api/projects?status=active&limit=50&offset=N`; paginates active projects in the current workspace through the authorized project service. |
| `project use` / `project configure` | Validates and saves the selected project in the repository-local ignored profile. Interactive selection supports search/pagination/cancel; explicit `--project` validates without a prompt. |
| `project current` | Prints the locally saved profile/workspace/project selection without an API request. |
| `init` / `doctor` | Bootstraps stable tracked design and ignored runtime state, then checks manifest, mappings, schemas, bindings, target, and repository health. |
| `apps list/catalog/register/assign` | Lists workspace Apps and the admin catalog, registers GitHub repositories, and assigns Apps to bindings with optimistic concurrency. |
| `content list/move` | Lists assigned/available inventory and moves content between projects with dependency and concurrency contracts. |
| `access show/grant/revoke` | Reads effective Core capabilities and administers grants through Control Center routes. Mutations require interactive review or explicit non-interactive `--yes`. |
| `sub-tenants list/create/members` | Lists and creates sub-workspaces and lists their members through tenant-admin routes. |
| `registration-links list/create/revoke` | Creates, lists, and revokes invitation links with fixed or per-registration scope, roles, expiry/use limits, member level, and optional accept-origin. Bearer URLs are redacted unless `--show-url` is explicit and otherwise remain in gitignored mode-0600 state. |
| `bindings list/available/configure/verify/sync` | Uses project-scoped Core and PluraDash Edge-DB/R2 routes. Configuration writes only the gitignored local resource mapping after confirmation; `sync` queues a complete Edge-DB synchronization. |
| `templates list/show/apply` | Validates reusable JSON requirements and explicit binding maps, materializes independent target projects, and never copies instance IDs or credentials. |
| `repo status/diff/pull/push/import-legacy` | Uses the project-assigned PluraDash App and default Connection mount through `GET /apps` and existing `/sync/pull`, `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/archive`, `/sync/save`, and `/sync/push`. Native manifest/blob-hash extraction, three-way base state, reviewed rebase, deterministic staging sessions, 500-file/10 MiB save batches, strict App commits, and resumable per-item reports are implemented. `--include-collections`, `--include-objects`, and `--include-aggregates` independently opt into ordinary pages, Objects, and the reviewed product/event aggregate workflow. Legacy originals and root deploy artifacts remain untouched. |
| `schemas list/pull/diff/create/update/push` | Synchronizes project schemas, attached specs, and frontend metadata with integer `expected_revision` and shared-spec authorization. |
| `collections list/pull/create/update/push` | Ordinary pages only with explicit `--include-collections` and integer `expected_version`; aggregate pages remain on their reviewed aggregate workflow. |
| `objects list/pull/create/update/push` | Project-assigned Objects with explicit `--include-objects`, `projectId` creation authorization, and integer `expected_version`. |
| `frontend targets/revalidation` and `revalidation test` | Returns secret-free frontend/status metadata, optional mode-0600 local secret generation with guided Wrangler handoff, and sanitized acknowledgement-only revalidation results. |
| `deploy-targets list` | `GET /api/projects/:projectId/deploy-targets/available`; prints public aliases, readiness, requirements, engine kind/RPC version, and upload limits. |
| `deploy-targets configure` | `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` with JSON config, automatic current baseline, and idempotency key. `--default` applies provider schema defaults and marks the target as default; interactive configuration can select an unconfigured target. |
| `deploy-targets check` | Validates local Node 22, CLI protocol, engine contract/capabilities, readiness, and upload limits. Never authorizes deployment. |
| `compile` | `POST /api/projects/:projectId/deploy` with stable schema keys read from the tracked project manifest. Core resolves authorized API slugs and writes validated compiler-owned files, canonical read-only `specy.bindings.json`, and receipt-hashed `.specy/generated/runtime-config.json`. |
| `build` | Verifies exact drift only for compile-managed Specy packages (`@specy/edge-runtime` in protocol 1 or explicitly named packages). Customer semver/file ranges remain valid through satisfying lockfile versions. Runs `npm ci --ignore-scripts` and fixed `npm run build` with an allowlisted child environment; `--update-lockfile` is explicit and cannot rewrite `package.json`. |
| `upload-bundle` | Creates bounded `bundle.zip` and `review-source.zip` plus build attestation. `--modules <dir>` separates Worker modules from `--assets <dir>`; module paths are attested. Manifest is only at review-source root. |
| `request-deploy` | Sends `{ bundleId, idempotencyKey }`; normally returns `awaiting_approval`. A super-admin approves through `POST /api/deploy-executions/:executionId/approve` or the German approval screen (`/admin/deploy-approvals`, super-admin-only, actions currently for `pluracon-workers`); the CLI cannot approve either way. |
| `promote` | Sends `{ promoteFromExecutionId, targetKey?, idempotencyKey }`; destination compatibility is checked, Core derives everything else. |
| `rollback` | Sends `{ rollbackToExecutionId, idempotencyKey }`; same public target and current binding revisions are required or a fresh compile is requested. |
| `retry` | `POST .../:executionId/retry` with a fresh idempotency key and review window. |
| `cancel` | `POST .../:executionId/cancel`; deploy-phase cancellation enters reconciliation. |
| `deployments watch` | Polls safe status with bounded backoff. Timeout leaves the server execution resumable. |
| `deploy` | Runs discovery/check → compile → build → upload → request → watch. |

Exactly one operation selector is accepted per execution-creation request. `targetKey` is valid only for promotion. Promotion/rollback start at attempt 1 with a parent and fresh authorization/approval.

### Runtime configuration and module uploads

`compile` reads stable schema keys only from tracked project files. Core authorizes and resolves those keys into `.specy/generated/runtime-config.json`, then pins the artifact into Receipt v3 and `buildArtifactHashes`. The CLI does not supply API UUIDs, tokens, signed media URLs, or Cloudflare `plain_text` bindings. Missing, pending, or ambiguous mappings fail compilation.

`upload-bundle --modules dist/server --assets dist/client` keeps Astro server chunks as Worker modules and static files as assets. Review archives exclude local `.wrangler`, `.astro`, `.specy/cli`, and `.specy/legacy` state. Repeated compilation handles read-only generated files on Windows and returns byte-identical receipts idempotently after exact ownership/content comparison.

Full contract: [`producer-runtime-configuration.md`](producer-runtime-configuration.md).

### Interactive TUI and saved selection

`specy configure` is an interactive layer over the same Core HTTP contracts, not a separate authorization path. It provides Account/Profile → Workspace → Authorized Project breadcrumbs, named-profile/workspace/project switching, search/pagination, back/cancel, effective-capability explanations, and read-only content/resource status. `specy configure --json` uses the deterministic status path and never prompts, even on a TTY. Non-TTY invocation without `--json` returns `interactive_required`.

Project/target selectors and destructive confirmations retain their flag-driven equivalents. Explicit `--project` wins for one invocation without overwriting the saved selection, while environment-mapping mutations require the saved project/workspace to match the target. Non-interactive destructive actions require explicit `--yes`; interactive confirmation defaults to No. A default target is preferred automatically, and reconfiguration supplies the current baseline. Project listing is capped at 500 entries with an explicit error rather than silent truncation. Bindings, templates, repository sync, and frontend/revalidation commands use these same review and authorization boundaries.

## 5. App archive and save limits

The CLI uses the existing PluraDash App contract rather than the removed generic snapshot limits: **500 files or 10 MiB per save batch** (including base64 overhead), **80 MiB per development file**, **2 MiB per production-snapshot file**, and the existing `PLURADASH_STAGING_TTL_HOURS` staging expiry (default 24 hours). ZIP entry count and compression-ratio checks remain defensive extraction guards, not a second snapshot format. Local design reads/writes use the same App development-file and ZIP-entry limits; the former 8 MiB/32 MiB/5,000-file profile was removed.

## 6. Verification

- CLI `npm run typecheck` and `npm test` — **91/91 passed**, including independent two-project templates, App archive adversaries, repeated compilation, stable-schema compile requests, multi-module upload, archive exclusions, real Windows DPAPI, and real ConPTY parity.
- Core — **1026/1026 tests**, **49/49 root UI tests**, and **137/137 PluraDash tests** passed before and after the production build. Frontend typecheck and production build passed. The full API typecheck retains 64 known unrelated diagnostics, with none in touched files.
- Field Notes — **16/16 tests** passed; Astro check reports zero errors and two test-only hints. Clean Node 22 producer builds succeeded.
- Real compilation generated the runtime artifact and corrected D1 API origin. Exact-artifact review verified matching hashes, 43 Worker modules, 15 assets, complete imports, and required compatibility flags.
- Latest reviewed deployment completed with active-readback confirmation. Blog/event pages and community read APIs return 200; two sub-tenant accounts completed OAuth, comments, map ownership, event registration/cancellation, refresh, replay rejection, and logout.
- D1 contains the expected migration ledger and all six fieldnotes-owned tables with the manifest checksum. Unauthenticated mutations return 401/403.
- `npm run pack:dry` — **139 files**, **163.1 kB packed / 835.2 kB unpacked**. The package remains **0.1.0 / protocol 1**.
- ESLint — **0 errors**, with 11 pre-existing warnings. Documentation links and `git diff --check` pass.

Open gates: guided baseline configuration with server-side hash sealing, versioned artifact/build profiles for additional deploy paths, canonical public npm distribution and dependency-vulnerability triage, waitlist/full-event operations, restricted multi-user rollout, real GitHub/R2 lifecycle gates, and clean installation on every supported OS. See [`fieldnotes-producer-pilot.md`](fieldnotes-producer-pilot.md).

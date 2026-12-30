# Producer CLI (`@specy/cli`)

**Status:** Phases 1–4B implemented in development as `@specy/cli` **0.1.0 / protocol 1**. The package includes profiles, scoped credentials, verified navigation, unified Clack/JSON configuration, project bindings/templates, native PluraDash App archive validation, and resumable content sync alongside the existing producer flow. Its **67-test suite**, real ConPTY parity, independent two-project templates, App archive adversaries, and package dry-run pass. The custom snapshot route/table/format was removed; Console and CLI use the default Connection mount and existing App → Project sync logic with no new migration or parallel storage implementation. No version upgrade is planned; Phase 5 pilot and live rollout remain gated.

- Satellite: `plugins/specy-cli/` (separate `.git`, gitignored workspace convention)
- Package: `@specy/cli` 0.1.0, Node.js 22, MIT (separate work)
- Upstream repository URL: **owner-supplied; not present in this workspace**
- Core contract: [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md)
- Package guide: `plugins/specy-cli/README.md`
- Change records: `plugins/specy-cli/specs/changes/2026-12-29-cli-initial-package.md`, `plugins/specy-cli/specs/changes/2026-12-30-cli-phase2-profiles-navigation.md`, `plugins/specy-cli/specs/changes/2026-12-30-cli-phase3-4-bindings-repository-sync.md`, and `plugins/specy-cli/specs/changes/2026-12-30-cli-app-native-repository-sync.md`
- Related plan: [Project Control Center](../plans/repository-control-center-cli.md) — shared Core spine for Console/CLI, project grants, environment-separated repository sync, bindings/templates, and multi-user workflows
- Implementation progress: **Phases 1–4B implemented in dev** — Core access/Control Center plus CLI profiles, bindings/templates, native App archive validation, and repository sync. The default Connection mount and existing App → Project sync/archive logic are wired without a new migration or parallel storage resolver. Phase 5 pilot, aggregate workflow, live migration/multi-tenant proof, other-OS checks, and clean Node 22 installation remain open. The package stays at 0.1.0.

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
| `access show/grant/revoke` | Reads effective Core capabilities and administers grants through Control Center routes. Mutations require interactive review or explicit non-interactive `--yes`. |
| `bindings list/available/configure/verify` | Uses project-scoped Core and PluraDash Edge-DB/R2 routes. Configuration writes only the gitignored local resource mapping after confirmation. |
| `templates list/show/apply` | Validates reusable JSON requirements and explicit binding maps, materializes independent target projects, and never copies instance IDs or credentials. |
| `repo status/diff/pull/push/import-legacy` | Uses the project-assigned PluraDash App and default Connection mount through `GET /apps` and existing `/sync/pull`, `/sync/status`, `/sync/changes`, `/sync/files`, `/sync/archive`, `/sync/save`, and `/sync/push`. Native manifest/blob-hash extraction, three-way base state, reviewed rebase, deterministic staging sessions, 500-file/10 MiB save batches, strict App commits, and resumable per-item reports are implemented. Legacy originals and root deploy artifacts remain untouched. |
| `schemas list/pull/diff/create/update/push` | Synchronizes project schemas, attached specs, and frontend metadata with integer `expected_revision` and shared-spec authorization. |
| `collections list/pull/create/update/push` | Ordinary pages only with explicit `--include-collections` and integer `expected_version`; aggregate pages remain on their reviewed aggregate workflow. |
| `objects list/pull/create/update/push` | Project-assigned Objects with explicit `--include-objects`, `projectId` creation authorization, and integer `expected_version`. |
| `frontend targets/revalidation` and `revalidation test` | Returns secret-free frontend/status metadata, optional mode-0600 local secret generation with guided Wrangler handoff, and sanitized acknowledgement-only revalidation results. |
| `deploy-targets list` | `GET /api/projects/:projectId/deploy-targets/available`; prints public aliases, readiness, requirements, engine kind/RPC version, and upload limits. |
| `deploy-targets configure` | `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` with JSON config, automatic current baseline, and idempotency key. `--default` applies provider schema defaults and marks the target as default; interactive configuration can select an unconfigured target. |
| `deploy-targets check` | Validates local Node 22, CLI protocol, engine contract/capabilities, readiness, and upload limits. Never authorizes deployment. |
| `compile` | `POST /api/projects/:projectId/deploy`; writes only validated compiler-owned files and canonical read-only `specy.bindings.json`. |
| `build` | Verifies exact drift only for compile-managed Specy packages (`@specy/edge-runtime` in protocol 1 or explicitly named packages). Customer semver/file ranges remain valid through satisfying lockfile versions. Runs `npm ci --ignore-scripts` and fixed `npm run build` with an allowlisted child environment; `--update-lockfile` is explicit and cannot rewrite `package.json`. |
| `upload-bundle` | Creates bounded `bundle.zip` and `review-source.zip` plus build attestation. Manifest is only at review-source root. |
| `request-deploy` | Sends `{ bundleId, idempotencyKey }`; normally returns `awaiting_approval`. A super-admin approves through `POST /api/deploy-executions/:executionId/approve`; the CLI cannot approve and the German dashboard UI is not yet implemented. |
| `promote` | Sends `{ promoteFromExecutionId, targetKey?, idempotencyKey }`; destination compatibility is checked, Core derives everything else. |
| `rollback` | Sends `{ rollbackToExecutionId, idempotencyKey }`; same public target and current binding revisions are required or a fresh compile is requested. |
| `retry` | `POST .../:executionId/retry` with a fresh idempotency key and review window. |
| `cancel` | `POST .../:executionId/cancel`; deploy-phase cancellation enters reconciliation. |
| `deployments watch` | Polls safe status with bounded backoff. Timeout leaves the server execution resumable. |
| `deploy` | Runs discovery/check → compile → build → upload → request → watch. |

Exactly one operation selector is accepted per execution-creation request. `targetKey` is valid only for promotion. Promotion/rollback start at attempt 1 with a parent and fresh authorization/approval.

### Interactive TUI and saved selection

`specy configure` is an interactive layer over the same Core HTTP contracts, not a separate authorization path. It provides Account/Profile → Workspace → Authorized Project breadcrumbs, named-profile/workspace/project switching, search/pagination, back/cancel, effective-capability explanations, and read-only content/resource status. `specy configure --json` uses the deterministic status path and never prompts, even on a TTY. Non-TTY invocation without `--json` returns `interactive_required`.

Project/target selectors and destructive confirmations retain their flag-driven equivalents. Explicit `--project` wins for one invocation without overwriting the saved selection, while environment-mapping mutations require the saved project/workspace to match the target. Non-interactive destructive actions require explicit `--yes`; interactive confirmation defaults to No. A default target is preferred automatically, and reconfiguration supplies the current baseline. Project listing is capped at 500 entries with an explicit error rather than silent truncation. Bindings, templates, repository sync, and frontend/revalidation commands use these same review and authorization boundaries.

## 5. App archive and save limits

The CLI uses the existing PluraDash App contract rather than the removed generic snapshot limits: **500 files or 10 MiB per save batch** (including base64 overhead), **80 MiB per development file**, **2 MiB per production-snapshot file**, and the existing `PLURADASH_STAGING_TTL_HOURS` staging expiry (default 24 hours). ZIP entry count and compression-ratio checks remain defensive extraction guards, not a second snapshot format. Local design reads/writes use the same App development-file and ZIP-entry limits; the former 8 MiB/32 MiB/5,000-file profile was removed.

## 6. Verification

- CLI `npm run typecheck` and `npm test` — **67/67 passed**, including independent two-project templates, native App manifest/blob-hash tamper/traversal/symlink/bounds/secret checks, 500-file/10 MiB batching, local 9 MiB acceptance, three-way sync, stale heads/writes, commit-failure base preservation, ambiguous/truncated mapping denial, opt-in content, legacy import, and secret handling.
- Core — **1003/1003 tests**, **49/49 root UI tests**, and **121/121 PluraDash tests** passed; frontend typecheck and production build passed. Touched API files have no filtered diagnostics; the full API typecheck retains 64 known unrelated diagnostics.
- Real Windows DPAPI scoped round-trips and an isolated real-ConPTY Clack-versus-JSON test passed. A real Chromium ProjectDetail smoke test downloaded the stub App archive after explicit opt-in with **0 browser errors**.
- Worker smoke — removed custom snapshot route returns JSON **404** and unauthenticated `GET /api/plugin/pluradash/apps` returns **401**.
- `npm run test:perf` — **1/1 passed** against the Terser production build. Bundle budgets pass at **3,976,420 bytes**, leaving **123,580 bytes** below the 4,100,000-byte owner ceiling; the operational total budget remains 4,096,000 bytes.
- `npm run pack:dry` — **103 files**, **116.9 kB packed / 585.2 kB unpacked**. The package remains **0.1.0**; no version upgrade is planned. Clean Node 22 installation on every supported OS remains open.
- ESLint — **0 errors**, with the same 11 pre-existing warnings.

Open gates: live authenticated disposable-tenant flow and Core migration/RPC proof, live default-mount R2/Cloudflare quota/catalog/expiry and real GitHub archive/commit verification, restricted A/B/C multi-user proof, the reviewed aggregate event/product sync workflow, macOS/Linux credential-store and real-TTY checks, clean Node 22 installation on all supported OSs, and the full `fieldnotes-dev` build/deploy pilot.

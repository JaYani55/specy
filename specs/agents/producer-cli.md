# Producer CLI (`@specy/cli`)

**Status:** implemented in development as `@specy/cli` 0.1.0 on 2026-12-29. The package is built, contract-tested, packed, installed from its tarball, and smoke-tested. It includes flag-driven commands plus an interactive TUI for project/target selection and confirmations. External publication and authenticated/live deployment remain gated.

- Satellite: `plugins/specy-cli/` (separate `.git`, gitignored workspace convention)
- Package: `@specy/cli` 0.1.0, Node.js 22, MIT (separate work)
- Upstream repository URL: **owner-supplied; not present in this workspace**
- Core contract: [`../platform/deploy-execution-engine.md`](../platform/deploy-execution-engine.md)
- Package guide: `plugins/specy-cli/README.md`
- Change record: `plugins/specy-cli/specs/changes/2026-12-29-cli-initial-package.md`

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

## 3. First-time auth configuration

```bash
# Default discovery
npx specy auth configure --api-url https://specy.example.com
npx specy auth login

# Community issuer
npx specy auth configure \
  --api-url https://specy.example.com \
  --auth-issuer https://auth.example.com/auth/v1
npx specy auth login

# Loopback dev-server
npx specy auth configure \
  --api-url http://localhost:8787 \
  --auth-issuer http://localhost:54321/auth/v1
npx specy auth login
```

The first login without saved configuration prompts for API URL and optional issuer URL. `--auth-issuer` / `SPECY_AUTH_ISSUER` takes a full issuer base URL, not a bare TLD. Custom issuers must exactly match the issuer advertised and trusted by Core. Remote URLs require HTTPS; only loopback development permits HTTP.

Interactive login uses OAuth 2.1 Authorization Code + PKCE, random `state`, S256, exact loopback callback validation, and OS-protected refresh-token storage (macOS Keychain, Linux Secret Service, Windows DPAPI). Access tokens remain in memory. `auth logout` clears the refresh token; `--purge-config` also deletes saved connection configuration.

CI uses an existing Specy PAT through `SPECY_TOKEN` or stdin. The CLI calls `POST /api/tokens/session`; PATs inherit the user’s authority and cannot repair missing claims or capabilities.

## 4. Commands

| Command | Contract |
|---|---|
| `project list` | `GET /api/projects?status=active&limit=50&offset=N`; paginates active projects in the current workspace through the existing authorized project service. |
| `project configure` | Retrieves available projects, opens the interactive selector, and saves the selected `projectId` locally. `--project <id>` validates and saves directly without a prompt. |
| `project current` | Prints the locally saved `projectId` without making an API request. |
| `deploy-targets list` | `GET /api/projects/:projectId/deploy-targets/available`; prints public aliases, readiness, requirements, engine kind/RPC version, and upload limits. |
| `deploy-targets configure` | `PUT /api/projects/:projectId/deploy-targets/:publicTargetKey` with JSON config, automatic current baseline, and idempotency key. `--default` applies provider schema defaults and marks the target as default; interactive configuration can select an unconfigured target. |
| `deploy-targets check` | Validates local Node 22, CLI protocol, engine contract/capabilities, readiness, and upload limits. Never authorizes deployment. |
| `compile` | `POST /api/projects/:projectId/deploy`; writes only validated compiler-owned files and canonical read-only `specy.bindings.json`. |
| `build` | Verifies exact pins and lockfile, runs `npm ci --ignore-scripts` and fixed `npm run build` with an allowlisted child environment. `--update-lockfile` is explicit. |
| `upload-bundle` | Creates bounded `bundle.zip` and `review-source.zip` plus build attestation. Manifest is only at review-source root. |
| `request-deploy` | Sends `{ bundleId, idempotencyKey }`; normally returns `awaiting_approval`. A super-admin approves through `POST /api/deploy-executions/:executionId/approve`; the CLI cannot approve and the German dashboard UI is not yet implemented. |
| `promote` | Sends `{ promoteFromExecutionId, targetKey?, idempotencyKey }`; destination compatibility is checked, Core derives everything else. |
| `rollback` | Sends `{ rollbackToExecutionId, idempotencyKey }`; same public target and current binding revisions are required or a fresh compile is requested. |
| `retry` | `POST .../:executionId/retry` with a fresh idempotency key and review window. |
| `cancel` | `POST .../:executionId/cancel`; deploy-phase cancellation enters reconciliation. |
| `deployments watch` | Polls safe status with bounded backoff. Timeout leaves the server execution resumable. |
| `deploy` | Runs discovery/check → compile → build → upload → request → watch. |

Exactly one operation selector is accepted per execution-creation request. `targetKey` is valid only for promotion. Promotion/rollback start at attempt 1 with a parent and fresh authorization/approval.

### Interactive TUI and saved project selection

The TUI is an optional interactive layer over the same HTTP contracts; it is not a separate authorization path. `project configure` lists active projects in the current workspace, lets the user select one, and saves `projectId` in the local CLI config. Later commands use that ID when `--project` is omitted. Explicit `--project` always wins for one invocation and does not overwrite the saved selection. If no ID is saved, interactive commands open the selector; non-TTY/CI shells return `project_id_required` with flag instructions.

The same TUI selects among multiple compatible deploy targets and confirms `deploy`, `rollback`, and `cancel`. A target marked `isDefault` is preferred automatically. `--yes` bypasses confirmation. `deploy-targets configure --default` applies provider schema defaults and marks the target as default; reconfiguration supplies the current baseline automatically. Compatibility errors include the actual readiness and Node-version reasons. Flags remain authoritative in CI and non-interactive shells. Project listing is capped at 500 entries with an explicit error rather than silent truncation.

## 5. Archive limits

Local preflight and Core enforcement use the same maximums: 40 MiB total request, 16 MiB compressed and 32 MiB uncompressed per archive, 8 MiB per file, 5,000 files per archive, 20:1 compression ratio, and 1 MiB metadata. Larger inputs require a separately reviewed profile, not a silent limit increase.

## 6. Verification

- `npm run typecheck`
- `npm test` — 26 tests covering URLs, real loopback OAuth+PKCE, PAT exchange, target/project selection, default-target configuration, saved-project reuse, compile paths, build isolation, archives, selectors, confirmations, and watch behavior; includes a real Windows DPAPI round-trip on Windows
- `npm run pack:dry`
- Install-from-tarball smoke test: `specy --help` and `specy --version`

Open gates: real-TTY TUI rendering and keyboard/cancel flows on every supported OS, OS credential-store smoke tests on all supported platforms, authenticated disposable-tenant flow, live Core migration/RPC and Supabase support-role validation, Cloudflare staging, and external npm publication.

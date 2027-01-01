# Specy CLI — developer and agent guide

**Package:** `@specy/cli` **0.1.0 / protocol 1**
**Audience:** human developers and coding agents building, synchronizing, and deploying Specy projects
**Canonical document:** `specs/agents/AGENT-DEV-README.md`
**Package copy:** `plugins/specy-cli/AGENT-DEV-README.md` (included in the npm tarball)

This guide documents the current development CLI, not a future command set. The Projects / Edge Runtime / CLI slice is still in active development and has no production compatibility guarantee. `pluracon-workers` is the first exercised deploy path; additional artifact/build profiles are planned, not implicitly supported.

Related contracts:

- `specs/architecture/deploy-runtime.md` — deploy-path boundaries and provider ownership.
- `specs/agents/producer-cli.md` — package boundary and verification summary.
- `specs/agents/producer-runtime-configuration.md` — generated runtime artifact and recovery.
- `specs/agents/edge-runtime.md` — customer-Worker ES256 authentication and authorization.
- `specs/plans/specy-runtime-specy-cli.md` — current implementation status and open gates.
- `specs/agents/fieldnotes-producer-pilot.md` — real deployment and browser acceptance evidence.

## 1. Install and first-run orientation

### Requirements

- Node.js **22** for CLI producer builds. The current development reference is Node 22.13.0; Node 24 can run repository tests but is rejected by `deploy-targets check` and `specy build`.
- A Specy API origin and an authenticated user or PAT.
- For `pluracon-workers` mutations: root console scope, `projects.deploy`, and verified Supabase JWT `user_roles` containing `support`.
- For history/watch: `projects.read` or an audited super-admin tenant scope.
- Independent super-admin approval through the reviewer API before provider mutation. The CLI cannot approve its own deployment.

### Install from the development tarball

```bash
cd plugins/specy-cli
npm ci
npm run typecheck
npm test
npm pack

# In a separate Node 22 project:
npm install --save-dev /absolute/path/to/plugins/specy-cli/specy-cli-0.1.0.tgz --ignore-scripts
npx specy --help
npx specy --version
```

After an external npm release, the normal form is:

```bash
npm install --save-dev @specy/cli@0.1.0
npx specy --help
```

Pin the exact version in CI and install with lifecycle scripts disabled. The package has no install scripts, auto-update, remote executable downloads, Cloudflare credentials, Supabase service-role key, or approval authority.

### Create a development profile

New installations default to `production` at `https://console.pluracon.org`. Use an explicit profile for other environments:

```bash
npx specy profile create \
  --name dev \
  --api-url https://specy-dev.jay-rathjen55.workers.dev \
  --auth-issuer https://<dev-project-ref>.supabase.co/auth/v1 \
  --use

npx specy auth login --profile dev
npx specy auth status --profile dev --json
npx specy workspace list --profile dev --json
npx specy project list --profile dev --json
npx specy project use --project <project-uuid> --profile dev --json
npx specy project current --profile dev --json
```

`--auth-issuer` / `SPECY_AUTH_ISSUER` is the full issuer base URL, not a bare domain. It must exactly match the issuer advertised and trusted by Core. Remote URLs require HTTPS; only loopback development allows HTTP.

For CI, inject a PAT as a secret:

```bash
SPECY_TOKEN=spc_... npx specy workspace list --profile dev --json
```

The CLI exchanges it through `POST /api/tokens/session`, optionally with `workspaceId`. A PAT inherits the user's authority; it cannot repair missing claims or capabilities.

## 2. Global conventions and safety rules

### Command parsing

- Grouped commands use the first two arguments, for example `specy project use` and `specy registration-links create`. Ungrouped commands use the first argument, for example `specy init`, `specy build`, and `specy deploy`.
- Options accept `--key value` and `--key=value`.
- A flag without a following value is boolean `true`. Unexpected positional arguments are rejected.
- Output is JSON unless a command explicitly provides interactive UI. `specy configure --json` is deterministic and never prompts, including on a TTY.
- Non-TTY invocation without `--json` returns `interactive_required` for `specy configure`. Other non-interactive commands never open selectors.

### Common options

| Option | Meaning |
|---|---|
| `--profile <name>` | Selects the named connection profile. |
| `--api-url <url>` | Overrides the profile API origin for the invocation. |
| `--auth-issuer <url>` | Overrides the expected OAuth issuer; it must match Core's advertised issuer. |
| `--client-id <id>` | Uses an existing OAuth client instead of dynamic registration. |
| `--workspace <id>` | Selects or switches workspace where supported. |
| `--project <id>` | Selects the project. Required when no saved project exists or in non-interactive mode. An explicit value wins for one invocation without replacing the saved selection unless the command is `project use`. |
| `--target <alias>` | Selects a public deploy-target alias. |
| `--json` | Requests deterministic JSON where applicable; most command results are already JSON. |
| `--yes` | Confirms a destructive/mutating action in non-interactive mode. Interactive confirmation defaults to **No**. |
| `--apply` | Applies a pull or push. Push requires it; pull without it is a preview. |
| `--rebase` | Allows a reviewed rebase when local and remote changes diverge or a file would be overwritten. |
| `--prune` | Allows approved local pruning during repository pull. Local deletions still require review. |
| `--include-collections` | Opts into ordinary page collection sync. Required again on both pull and push. |
| `--include-objects` | Opts into Object sync. Required again on both pull and push. |
| `--include-aggregates` | Opts into product/event aggregate sync through the reviewed aggregate workflow. |
| `--idempotency-key <key>` | Supplies a caller idempotency key where supported; otherwise a random UUID is generated. Reuse it only for the same logical retry. |
| `--force` | Allows `profile create` to replace an existing named profile. |

### Identity and file separation

- OS-user configuration contains connection data only. Refresh tokens use macOS Keychain, Linux Secret Service, or Windows DPAPI, keyed by **profile + verified JWT subject**. Access tokens remain in memory.
- Repository-local `.specy/cli/profiles/<profile>.json` contains workspace/project UUIDs, active slugs, schema/API mappings, frontend URLs, media mappings, resource mappings, revisions, content IDs/timestamps, snapshot IDs, and receipt IDs. It contains no access/refresh token or PAT.
- Tracked `.specy/specy.json`, project designs, schemas, collections, aggregates, objects, and templates remain environment-agnostic. Stable schema keys are used in tracked files; environment-specific API slugs remain in ignored profile state.
- `.specy/.gitignore` must ignore `cli/`; root ignore rules must also exclude `.specy/cli/`, `.specy/generated/`, `.specy/legacy/`, real env/secret files, `specy.bindings.json`, and generated `wrangler.jsonc`. The CLI fails closed rather than editing ignore files.
- Shared checkouts require distinct profile names per user. Cross-subject profile merging is rejected.
- `auth logout` clears only the selected profile/subject credential. `--purge-config` also removes that profile's configuration.

## 3. Profiles, workspaces, and projects

| Command | Options and behavior |
|---|---|
| `profile list` | Lists profiles and the active profile. |
| `profile create --name <name> --api-url <url> [--auth-issuer <url>] [--client-id <id>] [--use] [--force]` | Creates a profile. `--use` activates it; `--force` permits replacement. Production's API URL defaults to `https://console.pluracon.org`; other profiles require `--api-url`. |
| `profile use --name <name>` | Activates an existing profile. |
| `profile current` | Prints safe profile metadata without an API request. |
| `auth configure [--profile <name>] [--api-url <url>] [--auth-issuer <url>] [--client-id <id>]` | Saves connection overrides and activates the profile. |
| `auth login [--profile <name>] [--api-url <url>] [--auth-issuer <url>] [--client-id <id>]` | Runs OAuth 2.1 Authorization Code + PKCE with random state, S256, and exact loopback callback validation. |
| `auth status [--profile <name>] [--json]` | Refreshes if needed and prints subject, expiry, profile, and active workspace. |
| `auth logout [--profile <name>] [--purge-config]` | Clears the selected credential and optionally its configuration. |
| `workspace list` | Lists Core-authorized workspaces. |
| `workspace use --workspace <id>` | Verifies membership, switches active membership, refreshes the JWT, and verifies the target `tenant_id`. Clears prior project environment state. |
| `workspace current` | Prints the saved workspace/tenant selection. |
| `project list [--workspace <id>]` | Paginates active projects in the current workspace, capped explicitly at 500 rather than silently truncated. |
| `project use --project <id>` / `project configure --project <id>` | Validates and saves project selection. `project configure` is an alias. |
| `project current` | Prints profile, workspace, project ID, and active project slug without an API request. |
| `project rename --project <id> --slug <slug> --name <name> [--expected-updated-at <timestamp>] [--yes]` | Renames with optimistic timestamp concurrency. Slug must be lowercase kebab-case, maximum 80; name is required, maximum 120. |
| `configure` / `configure --json` | Interactive Account → Workspace → Project menu or deterministic status with capabilities, search, pagination, back/cancel, and doctor information. |

## 4. Bootstrap, Apps, content, and access

### Bootstrap and diagnostics

| Command | Options and behavior |
|---|---|
| `init --project <id> [--project-slug <slug>] [--rebase] [--refresh] [--skip-content] [--supabase-url <url>] [--yes]` | Imports published wiring into stable tracked design and ignored runtime state. `--rebase` permits reviewed overwrites, `--refresh` reloads remote definitions, `--skip-content` limits the import to wiring, and `--supabase-url` supplies the public Supabase origin for local runtime configuration. Runs `doctor` afterward. |
| `doctor [--project <id>] [--json]` | Checks manifest, profile/project mapping, schemas, bindings, deploy target, and repository state without mutating them. |
| `repo import-legacy --project <id> [--project-slug <slug>] [--rebase] [--yes]` | Imports a legacy design while preserving originals and secrets. `--rebase` is required before overwriting differing files. |

### Apps

| Command | Options and behavior |
|---|---|
| `apps list [--project <id>] [--assigned-only] [--json]` | Lists workspace Apps, optionally only those assigned to the selected project. |
| `apps catalog [--json]` | Lists the admin App catalog through the existing admin contract. |
| `apps register --project <id> --repo-id <number> --repo-name <owner/repo> --repo-url <https-url> [--default-branch <branch>] [--yes]` | Registers a GitHub repository through the existing admin API. |
| `apps assign --project <id> --app <workspace-repo-uuid> --binding <binding-uuid> [--expected-updated-at <timestamp>] [--yes]` | Assigns an App to a resource binding with optimistic timestamp checking. |

### Content inventory and movement

| Command | Options and behavior |
|---|---|
| `content list --project <id> --type <pages\|page_schemas\|products\|objects\|forms\|registration_links> [--assignment assigned\|available] [--json]` | Lists content inventory. Default assignment is `assigned`; `available` lists unassigned candidates. |
| `content move --source-project <id> --project <target-id> --type <type> --id <content-uuid> [--expected-updated-at <timestamp>] [--include-dependencies] [--reason <text>] [--yes]` | Moves content between projects using the existing dependency and concurrency contracts. `--include-dependencies` includes required related records; `--reason` records review context. |

### Project access

| Command | Options and behavior |
|---|---|
| `access show [--project <id>] [--json]` | Shows access mode, effective capabilities, explanations, and grants. |
| `access grant --project <id> (--grantee-user-id <id> \| --grantee-role-id <id>) --capability <tag>[,<tag>...] [--yes]` | Creates a project grant. Exactly one grantee form is required. `--grantee <id> --role` is the older shorthand for a role grant. |
| `access revoke --project <id> --grant <id> [--yes]` | Revokes a grant by ID. |

Capabilities are evaluated by Core, not by the CLI. UI hiding is not an authorization boundary.

## 5. Sub-tenants and registration links

| Command | Options and behavior |
|---|---|
| `sub-tenants list [--project <id>] [--json]` | Lists sub-workspaces and member counts. |
| `sub-tenants create --project <id> --name <name> [--yes]` | Creates a named sub-workspace through the tenant-admin route. |
| `sub-tenants members --project <id> --sub-tenant <id> [--json]` | Lists members of one sub-workspace. |
| `registration-links list [--project <id>] [--show-url] [--json]` | Lists links and remaining uses. URLs are redacted unless `--show-url` is explicit. |
| `registration-links create --project <id> --label <label> [--sub-tenant <id>] [--role <name>[,<name>...]] [--max-registrations <n>] [--expires-at <iso>] [--member-level benutzer\|team] [--edge-db <id>] [--accept-origin <url>] [--show-url] [--yes]` | Creates an invitation and stores its bearer URL only in gitignored, mode-0600 CLI state. `--edge-db` must name an ACTIVE Edge-DB from `GET /edge-db/available` (workspace check); the link is then explicitly connected — a unique verification tag is seeded into `_specy_registration_links` and acceptances land in `_specy_registrations` (see §5a). |
| `registration-links revoke --project <id> --link <id> [--yes]` | Revokes a link immediately. |

Registration-link semantics:

- Omit `--sub-tenant` for **per-registration mode**: each acceptance provisions a new user-bound sub-workspace. Use `--member-level benutzer` (default) for this SSO-only flow.
- Set `--sub-tenant <id>` for **fixed mode**: registrants join that existing sub-workspace. Fixed mode is forced to `benutzer`.
- `--member-level team` without a fixed sub-tenant creates root/workspace membership instead of a personal sub-workspace.
- `--role` is a comma-separated list of existing tenant-role names. `tenant-admin` is reserved and rejected.
- `--max-registrations` must be a positive integer; omission means unlimited uses.
- `--expires-at` must be a future ISO timestamp; omission means no expiry.
- `--accept-origin` changes only the origin of the acceptance URL, preserving `/register/<token>`. Use the actual frontend origin, not the Core API origin.
- `--show-url` prints the bearer URL. Omit it for normal logs/CI. The URL is always written to `.specy/cli/registration-links/<link-id>.json`, which must remain ignored.

**Existing-member confirmation:** a new account first lands in its bootstrapped personal workspace. After OAuth, it returns to the invitation and chooses **Join with your current account**. Core authorizes that scope switch before the runtime validates the refreshed token. An exhausted invitation still permits this idempotent confirmation, but never a new acceptance. Revoked and expired invitations remain closed.

### 5a. Edge-DB registration verification

A registration link explicitly connected to an Edge-DB gives the customer app a **provenance check inside its own D1**:

1. Link creation with an Edge-DB selection seeds `_specy_registration_links { link_id, verification_tag }` (platform migration 0009; the tag is generated plugin-side and lives only in the binding registry and the Edge-DB).
2. On acceptance Core emits the opaque `edge.sync.registration` queue message; the plugin writes `_specy_registrations { user_id, link_id, sub_tenant_id, verification_tag }` into exactly the bound Edge-DB — no tenant-wide fan-out.
3. The app verifies a JWT bearer with the seeded join (`_specy_registrations JOIN _specy_registration_links ON link_id`); a row without a seeded link fails the join and proves nothing. A valid JWT alone proves workspace membership, **not** invitation provenance.
4. Revocation removes the seeded link row (previously accepted users stay verifiable); re-binding replaces the tag, invalidating old acceptance rows for that link.

Trust note: the check is a trusted-local signal at the same level as the D1 binding itself — rows are written by the platform via the D1 API, not signed artifacts. Platform tables are never mirrored or exposed through the content read path.

## 6. Bindings and templates

### Bindings

| Command | Options and behavior |
|---|---|
| `bindings list --project <id> [--json]` | Lists current project bindings. |
| `bindings available --project <id> [--json]` | Lists available resources, Edge-DB features, and R2 candidates. |
| `bindings configure --project <id> --provider <key> --handle <name> (--resource <id> \| --create) [--bucket-name <name>] [--account-id <id>] [--jurisdiction <name>] [--features <a,b>] [--allowed-prefixes <p1,p2>] [--allowed-operations <read,list,write,delete>] [--yes]` | Configures and maps a binding. Use an existing `--resource` or request `--create`. R2-specific options are optional and least-privilege by default. |
| `bindings verify --project <id> --binding <id> [--yes]` | Runs the provider's verification ticket/probe. |
| `bindings sync --project <id> [--yes]` | Queues a complete project Edge-DB synchronization through the existing project-scoped route. |

Providers include `pluradash.cf_d1` and `pluradash.cf_r2`. Configuration writes only ignored local mappings; tracked designs retain requirements, not resource UUIDs. R2 defaults to `read`/`list` and the project prefix. Write/delete and shared prefixes require explicit opt-in.

### Templates

| Command | Options and behavior |
|---|---|
| `templates list` | Lists local reusable templates. |
| `templates show --template <name>` | Shows manifest and file hashes/sizes without secrets. |
| `templates apply --template <name> --project <id> --binding-map <file> [--include-collections] [--include-objects] [--include-aggregates] [--yes]` | Applies explicit resource mappings, materializes independent design, and pushes through the normal reviewed sync path. Conflicts or remote changes require pull/rebase first. |

Templates contain requirements and reusable design only—never instance IDs, receipts, base revisions, tokens, or secrets. Every required handle and deploy target needs an explicit map entry. A map entry can name an existing `providerResourceId` or request `create: true` with provider-specific input. Each target project needs its own map and independent resources/revisions.

## 6a. Edge-DB migration ledger

Application-owned D1 migrations (`.specy/edge-db/`) must be **registered** with Specy before `compile`/`deploy`; the CLI fails closed with `edge_db_registration_required` or `edge_db_registration_drift` otherwise. Registration requires **manifest version 2**: every migration needs a checksummed down pair (`down.path`/`down.sha256`) so the migration is reversible. Down SQL may only contain owned-prefix destructive statements (`DROP TABLE IF EXISTS`, `DROP INDEX IF EXISTS`, `ALTER TABLE … DROP COLUMN`, `DELETE FROM`). The app-owned journal table is declared via `ledgerTable` (default `<ownedTablePrefix>schema_migrations`).

| Command | Options and behavior |
|---|---|
| `edge-db lint [--project <id>]` | Validates the manifest locally (checksums, up/down pairs, safety rules). Prints `present: false` when the repository declares no app-owned migrations. |
| `edge-db register --project <id> [--version <n>] [--yes]` | Registers the checksummed up/down pairs through `PUT /api/plugin/pluradash/edge-db/app-migrations`. The server records the registering session (user id, JWT subject, time); identical re-registration is a no-op. Non-reversible manifests are rejected. |
| `edge-db ledger --project <id>` | Prints the merged migration ledger: platform journal read live from D1 (`_specy_migrations`), app journal, declarations with attribution, and drift/unregistered states. |
| `edge-db apply --project <id> --version <n> [--yes]` | Applies the lowest pending registered version server-side. The CLI sends the file content; the server executes it only when its SHA-256 equals the registered checksum. |
| `edge-db down-migrate --project <id> --version <n> [--yes]` | Reverses the **highest applied** version (LIFO). Prints the German data-loss warning naming the affected tables; non-interactive mode requires `--yes`. The server requires `confirmDataLoss: true`. |
| `edge-db restore --project <id> --version <n> [--apply] [--yes]` | Re-registers a previously downmigrated migration from the tracked design (restored via `repo pull`; `.specy/edge-db/**` is part of the repository tarball). `--apply` also applies the lowest pending version. |

The Edge-DB overview in the dashboard shows the same ledger ("Migrations-Journal") with registration/application attribution and a down-migrate button with an explicit data-loss confirmation; the dashboard never carries SQL — server-side reversal fetches the registered file from the App staging (R2).

## 7. Repository and content synchronization

### Repository commands

| Command | Options and behavior |
|---|---|
| `repo status --project <id> [--include-collections] [--include-objects] [--include-aggregates] [--json]` | Previews local/base/remote comparison without writing. |
| `repo diff --project <id> [same flags]` | Shows the detailed comparison. |
| `repo pull --project <id> [--include-collections] [--include-objects] [--include-aggregates] [--apply] [--rebase] [--prune] [--yes]` | Previews by default; `--apply` writes after confirmation. Uses reviewed fast-forward/rebase, backups, and per-profile base state. |
| `repo push --project <id> [--include-collections] [--include-objects] [--include-aggregates] [--apply] [--rebase] [--prune] [--yes]` | Requires `--apply`; pushes reviewed changes and returns completed/pending/failed operations with resumable state. |
| `repo import-legacy --project <id> [--project-slug <slug>] [--rebase] [--yes]` | Imports legacy design without executing code or changing original secrets. |

Repository sync uses the existing PluraDash App → Project mapping and default Connection mount, not a parallel snapshot service. It uses native manifests, Git blob hashes, deterministic per-profile/project sessions, existing staging expiry (`PLURADASH_STAGING_TTL_HOURS`, default 24 hours), and existing quota/catalog cleanup. Save batches are limited to **500 files or 10 MiB including base64 overhead**. Development files are limited to 80 MiB and production-snapshot files to 2 MiB.

Root `specy.bindings.json` and `.specy/generated/*` are compile outputs only. Repository sync never writes them and never executes pulled code.

### Schemas

| Command | Options and behavior |
|---|---|
| `schemas list --project <id>` | Lists project-assigned schemas. |
| `schemas map --project <id> --schema <stableKey> --api-slug <apiSlug>` | Maps a stable tracked key to an environment-specific public API slug in ignored profile state. |
| `schemas pull --project <id> --schema <stableKey> [--apply] [--rebase] [--yes]` | Pulls one schema design. |
| `schemas diff --project <id> --schema <stableKey>` | Diffs one schema design. |
| `schemas create --project <id> --schema <stableKey> --file <path> [--expected-revision <n>] [--apply] [--yes]` | Creates a schema from a tracked stable document. |
| `schemas update --project <id> --schema <stableKey> --file <path> [--expected-revision <n>] [--apply] [--yes]` | Updates with integer `expected_revision` (minimum 1). |
| `schemas push --project <id> --schema <stableKey> [--expected-revision <n>] [--apply] [--yes]` | Pushes the current tracked schema and synchronizes specs/frontend metadata. |

Tracked schema documents use `schemaSlug`, not environment API UUIDs. `apiSlug` in a document is rejected as an environment leak. Shared-spec changes check every enabled project attachment.

### Ordinary collections

| Command | Options and behavior |
|---|---|
| `collections list --project <id>` | Lists ordinary page collections. |
| `collections pull --project <id> --schema <apiSlug> --include-collections [--apply] [--rebase] [--yes]` | Pulls ordinary pages only. |
| `collections create --project <id> --schema <apiSlug> --include-collections --file <path> [--expected-version <n>] [--apply] [--yes]` | Creates an ordinary page; the JSON must include `pageSlug`. |
| `collections update --project <id> --schema <apiSlug> --include-collections --file <path> [--expected-version <n>] [--apply] [--yes]` | Updates with integer `expected_version` and `pageSlug`. |
| `collections push --project <id> --schema <apiSlug> --include-collections [--expected-version <n>] [--apply] [--yes]` | Pushes current ordinary page designs. |

`--include-collections` is mandatory for every collection workflow. Aggregate product/event pages must not be pushed as ordinary pages.

### Objects

| Command | Options and behavior |
|---|---|
| `objects list --project <id>` | Lists project-assigned Objects. |
| `objects pull --project <id> --object <slug> --include-objects [--apply] [--rebase] [--yes]` | Pulls one Object. |
| `objects create --project <id> --object <slug> --include-objects --file <path> [--expected-version <n>] [--apply] [--yes]` | Creates an Object with project authorization. |
| `objects update --project <id> --object <slug> --include-objects --file <path> [--expected-version <n>] [--apply] [--yes]` | Updates with integer `expected_version`. |
| `objects push --project <id> --object <slug> --include-objects [--expected-version <n>] [--apply] [--yes]` | Pushes the current Object design. |

`--include-objects` is mandatory for every Object workflow.

### Aggregates

Use `repo pull` / `repo push` with `--include-aggregates` for product and event aggregate designs. The aggregate workflow preserves product/canonical-page identity, event product references, operational schedules, integer product/page versions, and the existing event timestamp contract. It is not an ordinary collection push and does not claim cross-project atomicity.

## 8. Frontend and revalidation

| Command | Options and behavior |
|---|---|
| `frontend targets --project <id> --schema <stableKey> [--json]` | Resolves the stable key and returns secret-free frontend URL, targets, slug structure, and revalidation status. |
| `frontend revalidation --project <id> --schema <stableKey> [--generate-local-secret] [--json]` | Returns status. With `--generate-local-secret`, creates a project/schema-scoped secret in mode-0600 `.specy/.dev.vars` only when ignored and prints the guided Wrangler handoff without revealing the value. |
| `revalidation test --project <id> --schema <stableKey> --page <pageSlug> [--yes] [--json]` | Requests sanitized target acknowledgements. This is not proof of ISR, routing, or global propagation. |

## 9. Deploy-target discovery and configuration

| Command | Options and behavior |
|---|---|
| `deploy-targets list [--project <id>]` | Lists public aliases, readiness, requirements, capabilities, engine kind/RPC version, defaults, and upload limits. Internal class names, script names, raw configs, cloud IDs, and secrets are not exposed. |
| `deploy-targets check [--project <id>] [--target <alias>]` | Validates Node 22, CLI protocol, engine contract/capabilities, readiness, and upload limits. It never authorizes deployment. |
| `deploy-targets configure [--project <id>] [--target <alias>] [--config <file>] [--default] [--expected-baseline-hash <sha256>] [--idempotency-key <key>] [--status ready\|disabled] [--yes]` | Configures a target. `--config` supplies JSON; `--default` applies provider schema defaults and marks the target as default. Reconfiguration automatically supplies the current baseline unless explicitly overridden. |

Example non-secret `target-config.json` for the current Worker path:

```json
{
  "compatibilityDate": "2026-12-29",
  "compatibilityFlags": ["nodejs_compat", "global_fetch_strictly_public"],
  "workerSettings": {
    "subdomain": { "enabled": true, "previews_enabled": false }
  },
  "managedArrays": ["d1_databases", "r2_buckets"],
  "compilerOwnedPaths": [
    ".specy/generated/**",
    ".specy/generated/compilation-receipt.json",
    ".specy/generated/runtime.ts",
    "package.json",
    "specy.bindings.json",
    "wrangler.jsonc"
  ]
}
```

`accountId` is optional; when omitted, the provider uses its configured environment account. Do not put API tokens, private keys, raw binding secrets, or credentials in this file. Baseline changes require review and a fresh compile. Ad-hoc Wrangler edits are not a supported alternative.

## 10. Compile, build, upload, and deploy

### Clean producer sequence

```bash
npx specy deploy-targets check --project <project-uuid> --target pluracon-workers

npx specy compile \
  --project <project-uuid> \
  --target pluracon-workers \
  --out .

npx specy build

npx specy upload-bundle \
  --project <project-uuid> \
  --receipt <receipt-uuid> \
  --worker dist/server/entry.mjs \
  --modules dist/server \
  --assets dist/client \
  --source .

npx specy request-deploy \
  --project <project-uuid> \
  --bundle <bundle-uuid> \
  --watch
```

The combined form is:

```bash
npx specy deploy \
  --project <project-uuid> \
  --target pluracon-workers \
  --worker dist/server/entry.mjs \
  --modules dist/server \
  --assets dist/client \
  --source . \
  --yes
```

### What each stage guarantees

1. **`compile`** calls `POST /api/projects/:projectId/deploy` with stable schema keys from the tracked manifest. Core authorizes the project and schemas, resolves environment-specific API slugs, and returns compiler-owned files plus Receipt v3. It writes `.specy/generated/runtime-config.json`, binding adapters, `specy.bindings.json`, package metadata, and Wrangler output only to approved paths. `--out` defaults to the current directory.
2. **`build`** verifies Node 22 and the compile package plan. Exact drift checks apply only to Specy-managed packages (`@specy/edge-runtime` in protocol 1 or explicitly named packages). Customer semver/file ranges remain valid through satisfying lockfile versions. It runs `npm ci --ignore-scripts` and fixed `npm run build` with an allowlisted child environment. `--update-lockfile` is explicit and cannot rewrite `package.json`.
3. **`upload-bundle`** creates bounded `bundle.zip` and `review-source.zip` plus build attestation. `--worker` defaults to `worker.mjs`; `--modules` optionally separates all Worker modules; `--assets` defaults to `dist`; `--source` defaults to `.`. `--lockfile-hash` can supply the hash explicitly; otherwise it is computed. Local `.wrangler`, `.astro`, `.specy/cli`, `.specy/legacy`, env files, credentials, and nested Wrangler files are excluded and rejected server-side.
4. **`request-deploy`** sends `{ bundleId, idempotencyKey }` and normally returns `awaiting_approval`. `--watch` also polls. A super-admin must review exact source/bundle/receipt hashes through `POST /api/deploy-executions/:executionId/approve`; the CLI has no approval command.
5. **`deployments watch --execution <id>`** polls safe status with bounded backoff. Timeout leaves the server execution resumable. Exit 0 means `succeeded`, 2 means `reconciliation_required`, and 1 means another unsuccessful terminal state or CLI error.

Current Worker upload maxima:

| Limit | Maximum |
|---|---:|
| Total multipart request | 40 MiB |
| Compressed size per ZIP | 16 MiB |
| Uncompressed size per archive | 32 MiB |
| Individual file | 8 MiB |
| Files per archive | 5,000 |
| Compression ratio | 20:1 |
| Metadata | 1 MiB |

These are the current `pluracon-workers` profile limits, not a universal contract for future deploy paths.

### Promotion, rollback, retry, and cancellation

```bash
npx specy promote --project <project-uuid> --from-execution <execution-uuid> [--target <compatible-alias>] [--watch]
npx specy rollback --project <project-uuid> --to-execution <execution-uuid> [--watch] [--yes]
npx specy retry --project <project-uuid> --execution <execution-uuid> [--idempotency-key <key>]
npx specy cancel --project <project-uuid> --execution <execution-uuid> [--reason <text>] [--yes]
```

Exactly one operation selector is accepted per execution-creation request. `targetKey` is valid only for promotion. Core derives bundle, receipt, target, and provider-version references server-side. Promotion/rollback start at attempt 1 with a parent and fresh authorization/approval. Retries may reuse the deployment annotated with the same execution ID; promotions may reuse the parent version but require a distinct deployment because provider operation IDs are unique per execution.

## 11. Runtime authentication and content authorization

`@specy/edge-runtime` **0.4.0** is **ES256-only**. Generated adapters include:

```ts
createSpecyD1Binding(env.APP_DB, {
  expectedTenantId: '<workspace-uuid>',
  expectedProjectId: '<core-project-uuid>',
  expectedIssuer: 'https://<project>.supabase.co/auth/v1',
  jwksUrl: 'https://<project>.supabase.co/auth/v1/.well-known/jwks.json',
  specyApiOrigin: 'https://<specy-worker-origin>',
});
```

Authentication requires:

- one Bearer JWT with three parts, `alg = ES256`, and non-empty `kid`;
- a matching EC P-256 JWK (`kty = EC`, `crv = P-256`, and `alg = ES256` when present);
- a valid 64-byte raw `r || s` ECDSA signature;
- exact `iss` equality with `expectedIssuer`;
- acceptable `exp`/`nbf`/`iat` and a lease no longer than one hour plus tolerance;
- `token_audiences` containing `specy-customer-app` and standard `aud` containing `authenticated`;
- exact `tenant_id = expectedTenantId`, non-empty `sub`, and matching project config pins.

RS256, HS256, `none`, wrong curves/key types, wrong issuers, and malformed signatures fail closed. JWKS is cached for five minutes and refreshed once for unknown keys, signature failure, or rotation.

D1/R2 methods additionally enforce published status, shared-or-pinned project scope, object API/auth rules, entry grants, sub-workspace ownership, and server-side read-path projection. Root rows with `visibility = 'granted'` require explicit grants. Raw D1/R2 handles and unprojected data must never reach a browser.

## 12. Field Notes manual acceptance path

The current verified origin is:

```text
https://spc-f7f9123f1a80-01180dc70175-production.jay-rathjen55.workers.dev
```

The older `field-notes-ssr-dev.demo1-data109.workers.dev` origin belongs to a different account/script and is not the current target.

A one-use invitation and detailed steps are stored only in the external repository's gitignored `.specy/cli/MANUAL_TEST.md`. Do not copy its bearer token into documentation or source control.

Acceptance sequence:

1. Create the account through the invitation.
2. Sign in and approve OAuth consent.
3. Return to the invitation and choose **Join with your current account**. Exhaustion after the first use is expected; existing-member confirmation remains available.
4. Confirm `/account` shows the invited sub-workspace and `member` role.
5. Comment on `/blog/best-sandwich`.
6. Click a clear map area on `/#guestbook` and save a profile/pin.
7. Register for **Cooking Consultancy — Everyday Kitchen Reset** on `/products/cooking-consultancy` (2027-01-16, 11:00 Europe/Berlin, capacity 2).

The automated proof covered two distinct sub-tenants, callback replay rejection, HttpOnly/Secure/SameSite=Lax cookies, refresh, logout, comment creation, map owner update/delete isolation, event idempotency/cancellation, and capacity release. Disposable rows and invitations were cleaned afterward.

## 13. Troubleshooting

| Symptom | Meaning and action |
|---|---|
| `profile_exists` | The named profile already exists. Choose another name or use `--force` after reviewing it. |
| `project_id_required` | No saved project exists in non-interactive mode. Run `project use` interactively or pass `--project <id>`. |
| `project_mapping_mismatch` / `workspace_mapping_mismatch` | Saved and target project/workspace differ. Run `project use` or `workspace use` before mapping mutations. |
| `target_incompatible` / Node 22 required | Use Node 22 for producer commands and re-run `deploy-targets check`. |
| `configuration_required` | Configure the deploy target before compile. |
| `target_drift` / `stale_bindings` / `stale-review` | Baseline, binding, or reviewed hashes changed. Recompile and submit a new reviewed artifact; never edit generated files to force a match. |
| `receipt_mismatch` / `generated_input_mismatch` | Upload metadata and compile outputs differ. Re-run compile/build/upload as one sequence. |
| `main_module_missing` | The Worker entry is absent from `--modules`. Check `--worker` and module directory. |
| `awaiting_approval` | Normal state, not an error. Complete independent hash review through the reviewer API. |
| `reconciliation_required` | Provider outcome is uncertain. Use the reviewer reconciliation route; do not blindly retry a mutation. |
| `tenant_mismatch` after first login | The account is still in its personal workspace. Reopen the invitation and choose **Join with your current account**, then refresh the session. |
| Invitation `exhausted` | New registrations are closed. Existing members can still confirm their current scope; create a new link for another new account. |
| HTTP 429 `Zu viele Versuche` | Core's public registration limiter is 5 attempts per 10 minutes per IP/isolate. Wait for the window; do not bypass it. |
| `EPERM` on Windows recompilation | Generated files may be read-only. Current CLI uses atomic permission handling and backup/restore; rerun compile and preserve the generated modes. |
| `Cannot find package '@specy/edge-runtime'` | The development tarball/mirror is unavailable. Use the owner-approved package source; canonical public distribution remains an open gate. |
| Both registration forms appear | Update to the current layout with global `[hidden] { display: none !important; }`; older CSS allowed `display:grid` to override `hidden`. |
| Event UI reads `registrationStatus` of undefined | Use the current API where GET/PUT/DELETE all include `event: eventStatusDto(event)`. |
| Old frontend origin returns 404 for new routes | Use the derived current Worker origin, not the older account-specific `demo1-data109` origin. |

## 14. Boundaries and open gates

- Core owns identity, project authorization, receipts, generic review/execution ledger, outbox, generation fences, checkpoints, and confirmation.
- Each deploy-path provider owns its artifact/build profile, configuration schema, credentials, runtime adapter, provider steps, readback, reconciliation, rollback, retention, and trust topology.
- Orchestration engine kind is not the customer runtime. Workflow or HTTP orchestration can deploy Workers, WfP namespaces, or Docker hosts.
- The current compile/upload/CLI path is still Worker-specific. DO/HTTP engine kinds have type and fake-dispatcher support, not complete production adapters. `appKind: "container"` is metadata, not container deployment support.
- Versioned artifact/build profiles are required before calling arbitrary deploy paths interchangeable. The CLI must negotiate them explicitly and fail closed on unknown profiles.
- Every path needs independent configuration, credentials, disable/drain/upgrade controls, and trust review. The current same-isolate risk acceptance is specific to `pluracon-workers` v1 and is not inherited by other providers.
- Untrusted producers require a separate isolation design: separate engine Worker, scoped resource brokering, and replay-protected grants. A hook or Workflow alone is not isolation.
- Open work includes guided baseline configuration, approval-screen coverage for additional deploy paths (the pluracon-workers screen at `/admin/deploy-approvals` is implemented), canonical npm distribution and vulnerability triage, waitlist/full-event operations, restricted multi-user and real GitHub/R2 gates, clean installation on every supported OS, and production canary.

## 15. Verification commands

```bash
# CLI satellite
cd plugins/specy-cli
npm run typecheck
npm test
npm run pack:dry

# Core
npm run typecheck
npm run typecheck:edge-runtime
npm test
npm run build
npm run test:ui

# PluraDash
from the Core root:
npx vitest run --config plugins/pluradash/vitest.config.ts

# Field Notes
cd /path/to/fieldnotes-dev
npm test
npm run check
npx -y node@22.13.0 node_modules/@specy/cli/dist/cli.js build
```

Current evidence: Core **1026/1026**, Edge Runtime **13/13**, PluraDash **137/137**, CLI **91/91**, root UI **49/49**, Field Notes **16/16**. The full API typecheck retains 64 known unrelated diagnostics; touched files introduced none. Field Notes Astro check reports zero errors and two test-only hints.

Always verify documentation links, `git diff --check`, exact artifact hashes, and the actual deployed origin before claiming a workflow is ready.

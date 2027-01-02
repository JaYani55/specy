# Migration preparation — dev → main (production merge)

> **Status:** prepared 2027-01-01 — merge NOT yet scheduled; this document is the pre-merge comparison and break-risk report plus the ordered production runbook.
>
> **Comparison basis:** local production checkout `C:\CodingProjects\OSS\service-cms\service-cms` (branch `main`, HEAD `76389bd`, committed 2026-12-03) against this dev workspace (branch `dev`, HEAD `4aebf8c`). `main` is a verified ancestor of `dev` (`git merge-base` = `76389bd`), so `git diff 76389bd..HEAD` is the exact merge diff.

## 1. Scope of the merge (measured)

| Metric | Value |
|---|---|
| Commits dev ahead of main | **75** (2026-12-03 → 2027-01-01) |
| Files changed | **496** (+68,219 / −1,193) |
| New core migrations | **52** (`202612010001` → `202612300009`; main has 101 SQL files, dev 150 — superset, zero renames/deletions) |
| New API route mounts | `auth`, `core-hooks`, `runtime-hooks`, `runtime-plugins`, `edge-sync`, `publish-tokens`, `visibility`, `admin/bindings`, + the plugin-mounted `projects` / `deploy-executions` surfaces |
| New workspace | `packages/edge-runtime` (npm workspaces; resolves locally, **no registry dependency for the core build**) |
| Supabase Edge Functions (`functions/`) | **unchanged** (`deliver_webhooks`, `send_email` already in main) |
| Plugin workspaces | untracked by git in BOTH branches — prod must install/update them separately (see §4) |

What production (main) already runs: multi-tenancy v1, forms + mail queue, products/events catalogue, outbound webhooks, MCP, secrets/plugin-claims registry, deployment-state tracking, BIPS (bindings provisioning, state:recheck). What it does **not** have: the entire December arc — RBAC rework (Chunks 1/1.5/1.6/1.7), core hooks registry, edge-sync outbox/queue, Core Projects + resource bindings, the deploy-execution engine, the Edge Runtime, and the CLI slice.

## 2. Production-breaking risk report

Ordered by severity. Every claim cites its source file in the dev tree.

### 🔴 R1 — Custom access token hook v2 changes EVERY issued JWT (auth contract cut)

`migrations/202612010002_custom_access_token_hook_v2.sql` (+ hotfix `202612060001`):

- `tenant_id` / `sub_tenant_id` / `tenant_roles` / `is_tenant_admin` now come from the **active `tenant_users` row** — users without an active membership emit **no tenant claims** (invariant CI-6). Production users whose active-tenant pointer is unset or stale lose tenant claims until they switch workspace once.
- New `token_audiences` claim; `aud` stays `authenticated`.
- PAT mint-intent consumption (`api_token_mint_intents`) — the PAT-exchange flow (`POST /api/tokens/session`) changes semantics.

**Breaks if skipped:** the new API guards read `token_audiences` / tenant-scope claims; with the old hook body still configured in the Supabase Auth settings, every freshly minted token is treated as legacy (see R5) and new surfaces deny.

**Deployment mechanics (automated):** v2 uses `CREATE OR REPLACE FUNCTION public.custom_access_token_hook` — the SAME function name the Supabase Auth hook URI (`pg-functions://postgres/public/custom_access_token_hook`) already points at, so applying the migration switches the hook in place. `npm run migrations` additionally re-asserts the registration through the Management API (`registerAuthHook()` in `scripts/lib/core-update.mjs` — PATCH `/v1/projects/{ref}/config/auth`) and prints `Auth hook registration verified.`; `npm run auth:check` then confirms `hook v2 — two-tier tenancy + audiences` with a synthetic claim mint. No dashboard click is required. All sessions issued before the migration carry old claims (legacy window, R5).

### 🔴 R2 — Hard tenancy cutover strips admin reach from content RLS

`202612010001_tenant_scope_foundation`, `202612010004_objects_tenancy_upgrade`, `202612010007_rls_hard_tenancy_cutover`:

- `is_super_admin()` / global `is_content_admin()` reach is **removed** from the shared content-RLS helpers — tenant access flows exclusively through ownership + membership. Super-admins must hold explicit memberships (self-grant via `202612010006_tenant_support_grants`, which must run BEFORE the cutover — the ordering already enforces this).
- `objects` gains `sub_tenant_id`, `version` (optimistic locking), tenant-scoped slug uniqueness (global `unique(slug)` → per-tenant) — **existing prod objects with duplicate slugs across tenants would violate the new constraint**; check for duplicate `lower(slug)` collisions before migrating.
- End-users lose direct table CRUD (read via projection RPCs) — any external consumer that wrote `objects` directly with a user JWT breaks; the supported write path is the object API/MCP.

### 🔴 R3 — Global default schemas backfill re-stamps orphan pages

`202612210001_global_schema_page_tenant_backfill` + `202612070001_console_published_scope_fix` + scoped-visibility commits: console-created pages under the seeded global schemas (`blog`, `service-product`, …) historically had `tenant_id = null` and leaked cross-tenant. The backfill stamps them with the **owner's default workspace**. Risk on prod: pages that were intentionally "global" change visibility; existing per-account page listings change. Review the orphan set with a read-only count query before applying.

### 🟠 R4 — New Cloudflare infrastructure must exist before the Worker deploy

`wrangler.default.jsonc` + `api/lib/supabase.ts` `Env` additions:

- **Queues (generator-owned):** `EDGE_SYNC_QUEUE` and `DEPLOY_EXECUTION_QUEUE` — create `{worker-name}--core--edge-sync` (documented) and the deploy-execution queue before deploy; `bindings:provision` / the setup wizard handle the merge into `wrangler.jsonc`.
- **Cron trigger:** hourly `0 * * * *` added (residual outbox drain + `system.scheduled` plugin fan-out — plugin sweeps: stale-provisioning recovery, daily-gated reconcile).
- **Workflow binding:** `DURABLE_EXECUTION_RUNNER` from the PluraDash `workflow_exports`/`wrangler_intents` (deploy engine) — Cloudflare Workflows must be available on the prod account.
- **BIPS plugin bindings:** new Secrets-Store entries (e.g. `SS_PLURADASH_D1_API_TOKEN`) and per-environment D1/R2 resources — `npm run bindings:provision` after installing the updated plugin workspaces.

Graceful-degradation note: the code treats absent queues/workflow as optional (`EDGE_SYNC_QUEUE?`, `DEPLOY_EXECUTION_QUEUE?`) — a missing queue degrades freshness/recovery rather than hard-failing, but should not be relied on in production.

### 🟠 R5 — Legacy-token tolerance window needs an owner decision

`api/lib/auth.ts` marks tokens without `token_audiences` as `legacyClaims` and tolerates them "until the documented cutoff date — then strict." The cutoff is **not yet set**. After the hook-v2 switch, sessions minted by the OLD hook (users who don't re-login) keep working until the cutoff; setting it too early locks out active sessions, too late leaves claim-less tokens on strict new surfaces. **Decision required before merge** (recommended: set cutoff = merge date + 7 days).

### 🟠 R6 — Edge-sync outbox requires pg_net + a seeded flush secret

`202612220003_edge_sync_outbox`, `202612230001_edge_sync_webhook_dispatch`, `api/routes/edgeSync.ts`: write-time dispatch uses a pg_net notify trigger POSTing to `/api/edge-sync/flush` with a bearer from `system_config` (`edge_sync.webhook_secret`). **Prod steps:** ensure the `pg_net` extension is available on the prod Supabase project, and seed the secret AFTER the Worker deploy (write-after-confirm; the migration alone does not seed it). Without it, edge-sync falls back to the hourly cron only.

### 🟠 R7 — Plugin workspaces are untracked; prod must install + migrate them

The PluraDash plugin (Edge-DB/R2 services, deploy target, approval screen) and `@specy/cli` are separate repositories. Prod must: install the updated `pluradash` plugin workspace, install `specy-cli` if desired, and apply the plugin migrations **036 → 049** (managed Edge-DBs, allowances, features, migrations manifest, R2 lifecycle, project scope, retention, app kinds, app-migration registry 048, registration-link bindings 049 — each with a downmigration). `npm run plugin:install` + the migration runner; verify with `state:recheck`.

### 🟡 R8 — ES256 requirement (deferred until customer Workers exist on prod)

`@specy/edge-runtime` 0.4.0 is **ES256-only** with exact issuer validation. This constrains **customer Workers**, not the core. Prod's Supabase project must have an asymmetric **ES256 (EC P-256) signing key active** before any customer frontend authenticates against its Edge-DB. No prod breakage at merge time; flag as a gate for the first prod customer deployment.

### 🟡 R9 — Schema API-token gating added (default off)

`202612010008_frontend_publish_tokens`, `202612220002_page_schema_api_token_required` (`default false`): schemas can now require API tokens. Default is safe, but the publish-token surface changes how new frontends register — existing registered frontends keep working; document for operators.

### 🟡 R10 — Registration links / sub-workspaces change onboarding

`202612080002` + levels/visibility + `202612140001/2/3`: registration links, member levels (`benutzer`/`team`), per-registration sub-workspaces, SSO-only sub-tenant identities. Existing prod users are unaffected at merge (claims resolve from active membership), but the **dashboard organization surfaces and onboarding flow change**; the plugin visibility override chain (CI-34/44) affects which accounts see the plugin.

### 🟢 R11 — Low-risk mechanics

- `package.json`: new dev deps (vitest, Playwright, terser, testing-library), `workspaces: ["packages/*"]`, new scripts (`test:ui`, `test:perf`, `typecheck:edge-runtime`, `hooks:sync`). Prod build needs Node 22 for producer flows.
- `@specy/edge-runtime` resolves via the **workspace** — no npm publication required for the core build (the loopback-mirror risk applies only to external customer projects).
- Frontend: bundle budgets/tests already ratcheted in dev; new pages lazy-loaded (enforced by test).
- `.env.example` adds `SUPABASE_ACCESS_TOKEN` (PAT-gated Postgres tests only).
- Docs/tests: 144 specs files, 79 tests — no runtime impact.

## 3. Pre-merge data checks (executed 2027-01-01 on production — all clean)

Executable SQL lives in the runbook checklist (Phase 1); rationale:

1. `objects`: duplicate `lower(slug)` within what would become tenant scope → conflicts fail the uniqueness cutover.
2. Count orphan pages under global default schemas (`tenant_id IS NULL`) → preview R3 stamping.
3. Users with no active `tenant_users` membership row → will lose tenant claims under hook v2 (CI-6); list them for the operators.
4. Existing `tenant_users` rows → the two-tier columns backfill; verify counts before/after.
5. Supabase project extensions: confirm `pg_net` availability.

## 4. Production runbook — complete checklist with commands

Run everything from the dev workspace at the merge commit. The migration runner targets the project from `SUPABASE_URL` in `.env` — point it at the production project for this run.

### Phase 0 — Access & configuration

```bash
git checkout dev && git pull && git status            # clean tree at the merge commit
node --version                                        # Node 22 for producer flows
npm ci

# .env must point at PRODUCTION:
#   SUPABASE_URL=https://<prod-project-ref>.supabase.co
#   SUPABASE_ACCESS_TOKEN=sbp_…        # PAT: supabase.com/dashboard/account/tokens
#   VITE_SUPABASE_PUBLISHABLE_KEY / anon key as applicable

npx wrangler whoami                                   # verify the production account
```

- [ ] `.env` points at the production project, PAT present
- [ ] `npx wrangler whoami` shows the production account
- [ ] Node 22 active

### Phase 1 — Pre-merge data checks (Supabase Dashboard → SQL Editor, production project)

```sql
-- 1a. objects: duplicate slugs within tenant scope would FAIL the cutover (R2)
select lower(slug) as slug, count(*) from public.objects group by 1 having count(*) > 1;

-- 1b. orphan pages under global default schemas that R3 will re-stamp
select p.id, p.slug, p.owner_user_id
from public.pages p
join public.page_schemas s on s.id = p.schema_id
where s.tenant_id is null and p.tenant_id is null;

-- 1c. users WITHOUT an active membership → lose tenant claims under hook v2 (R1/CI-6)
select u.id, u.email
from auth.users u
where not exists (
  select 1 from public.tenant_users tu
  where tu.user_id = u.id and tu.status = 'active'
);

-- 1d. pg_net availability for the outbox flush trigger (R6)
select * from pg_available_extensions where name = 'pg_net';
select * from pg_extension where extname = 'pg_net';
```

- [x] 1a empty (or conflicts resolved) — **executed 2027-01-01 on production: no rows** (no slug conflicts; R2 cutover safe)
- [x] 1b reviewed — **executed 2027-01-01: no rows** (no orphan pages; R3 backfill is a no-op on production)
- [x] 1c reviewed — **executed 2027-01-01: no rows** (every user has an active membership; nobody loses tenant claims under hook v2)
- [x] 1d pg_net available/installed — **executed 2027-01-01: pg_net 0.19.5 installed** (outbox flush trigger ready)

> Re-run 1a and 1b immediately before Phase 3 if any content is created between the check and the maintenance window (the checks reflect the data state at execution time).

### Phase 2 — Backup & rollback point

```bash
# Supabase Dashboard → Database → Backups → manual backup, or via the pooler:
pg_dump "postgresql://postgres.<prod-ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres" \
  -Fc -f prod-pre-merge.dump

npx wrangler deployments list                         # note the live Worker version
```

- [ ] Full Supabase backup taken
- [ ] Live Worker version noted
- [ ] Maintenance window announced (claim-shape change logs users out; RLS changes during traffic are unsafe)

### Phase 3 — Database migrations + auth hook

```bash
npm run migrations -- --dry-run     # lists the pending migrations, applies nothing
npm run migrations                  # applies them + records deployment_state + re-registers the auth hook
npm run migrations                  # MUST report: no pending migrations (idempotency proof)
npm run auth:check                  # MUST print: hook v2 — two-tier tenancy + audiences (202612010002 + hotfix)
npm run hooks:sync -- --check       # core_hooks registry ↔ database consistent
```

Drift fallback (only on explicit, reviewed conflict):

```bash
npm run migrations -- --replay <migration-file> --force
```

- [ ] 52/52 applied, second run clean
- [ ] `auth:check` reports hook v2, synthetic claim mint OK
- [ ] `hooks:sync -- --check` passes

### Phase 4 — Post-migration data verification (SQL Editor)

```sql
select count(*) from public.sub_tenants;                              -- two-tier tenancy landed
select count(*) from public.tenant_users where sub_tenant_id is not null;
select component, status from public.deployment_state order by updated_at desc limit 10;
```

- [ ] `sub_tenants` reachable, `tenant_users` backfilled
- [ ] `deployment_state` shows the core migration run

### Phase 5 — Plugins (untracked workspaces — prod must install + migrate)

```bash
npm run plugin:install -- --list    # workspace + registered plugins
npm run plugin:install -- --all     # install pluradash (updated) + specy-cli if desired
npm run update:plugins              # validates + applies pending PLUGIN migrations 036–049 (PAT) + records state
npm run update:plugins -- --force   # only on reviewed checksum drift
npm run state:recheck -- --sync
```

- [ ] pluradash installed at the current workspace revision
- [ ] plugin migrations 036–049 applied (`edge_db_app_migrations`, `edge_db_registration_links` present)
- [ ] `state:recheck` green for plugin components

### Phase 6 — Cloudflare resources (before the Worker deploy)

```bash
# queues (generator-owned bindings reference these exact names)
npx wrangler queues create <worker-name>--core--edge-sync
npx wrangler queues create <worker-name>--core--deploy-executions

# D1/R2/Secrets-Store intents per environment (BIPS)
npm run bindings:provision
npm run bindings:check              # audits queue/secret existence for deploy
```

Cron trigger and the `DURABLE_EXECUTION_RUNNER` workflow binding come from the generated `wrangler.jsonc` at deploy time.

- [ ] both queues created with the exact `{worker-name}` prefix
- [ ] `bindings:check` passes
- [ ] Workflows available on the account

### Phase 7 — Edge-sync flush secret

```bash
openssl rand -hex 32                # generate the secret
```

```sql
-- Supabase SQL Editor (production)
insert into public.system_config (namespace, key, value) values
  ('edge_sync', 'webhook_url', 'https://<prod-worker-domain>/api/edge-sync/flush'),
  ('edge_sync', 'webhook_secret', '<openssl-output>')
on conflict (namespace, key) do update set value = excluded.value, updated_at = now();
```

- [ ] both rows present (write-time dispatch enabled; hourly cron remains the backstop)

### Phase 8 — Build & deploy

```bash
npm run build                       # prebuild runs registry sync + hooks lint
git status                          # generated files consistent
npm run deploy                      # core Worker + dashboard assets
npm run state:recheck -- --sync     # core Worker/migrations/auth-hook rows green
```

- [ ] deploy succeeded, version noted
- [ ] `state:recheck` fully green

### Phase 9 — Smoke tests (production)

```bash
npm run auth:check                  # auth pipeline against prod

# CLI against production (fresh profile)
npx specy profile create --name prod --api-url https://<prod-worker-domain> \
  --auth-issuer https://<prod-ref>.supabase.co/auth/v1 --use
npx specy auth login --profile prod
npx specy auth status --profile prod --json
npx specy project list --profile prod --json

# registration verification layer (link creation is CLI-testable)
npx specy registration-links create --project <uuid> --label prod-smoke --edge-db <edge-db-id> --yes
npx specy registration-links revoke --project <uuid> --link <id> --yes

# edge-sync flush (write-time dispatch)
curl -X POST https://<prod-worker-domain>/api/edge-sync/flush \
  -H "Authorization: Bearer <edge_sync.webhook_secret>"      # expect {"ok":true,...}
```

Manual (browser): dashboard login issues fresh claims (`token_audiences`, `tenant_id`), workspace switch, Projects control center, forms answer retrieval, mail queue delivery, outbound webhook delivery, MCP session, schema registration + public pages API, Edge-DB create dialog.

- [ ] login issues fresh claims
- [ ] CLI profile round-trip works against prod
- [ ] registration-link create/revoke with `--edge-db` OK
- [ ] flush endpoint returns `ok: true`
- [ ] forms/mail/webhooks/MCP spot checks pass

### Phase 10 — Legacy cutoff + follow-ups (R5)

- [ ] Set the legacy-token cutoff date once fresh-claim logins are confirmed (R5 decision)
- [ ] Schedule the ES256 signing-key decision before the first prod customer Worker (R8)
- [ ] Keep `prod-pre-merge.dump` until the first successful weekly backup after merge

### Phase 11 — Rollback (only if the merge must be reverted)

Core migrations are idempotent but **not backward-safe** — rollback = restore + pinned redeploy:

```bash
# restore the Supabase backup (Dashboard → Database → Backups, or pg_restore from prod-pre-merge.dump)
git checkout <main-commit-sha> && npm ci && npm run build && npm run deploy
# plugin removal (if needed) — uninstall-plugin prompts for the 036–049 downmigrations
```

## 5. Rollback

The December migrations include destructive RLS rewrites and claim-contract changes; they are **idempotent but not backward-compatible**. Rollback after application = restore the Supabase backup + redeploy the pinned `main` Worker version. No code-level downmigrations exist for core (plugin migrations 036–049 DO have downmigrations for clean plugin uninstall).

## 6. Open decisions for the owner

1. Legacy-token cutoff date (R5).
2. Whether the production Supabase project switches to ES256 signing keys at merge or before the first customer Worker (R8).
3. Production plugin inventory: which plugins are installed today and whether `specy-cli` ships to prod operators (R7).
4. Whether the deploy-execution engine is enabled on prod at merge or remains dev-only (target registration is per-environment; leaving it unconfigured keeps the surface dormant).

## 7. Related documents

- [`specy-runtime-specy-cli.md`](specy-runtime-specy-cli.md) — active dev slice status
- [`../auth/authentication-authorization.md`](../auth/authentication-authorization.md) — hook v2 / audiences contract
- [`../platform/unified-setup-tui.md`](../platform/unified-setup-tui.md) — setup steps incl. queue creation (step 4b)
- [`../platform/core-hooks-registry.md`](../platform/core-hooks-registry.md) — hooks:sync backfill
- [`../changes/2026-12-31-pluracon-workers-approval-ui.md`](../changes/2026-12-31-pluracon-workers-approval-ui.md) — approval surface (prod-gated)

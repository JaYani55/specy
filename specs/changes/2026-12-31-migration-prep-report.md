# Migration preparation report (dev → main)

## Summary

Added the migration-preparation plan for merging `dev` into `main` (production). The comparison is based on the local production checkout (`C:\CodingProjects\OSS\service-cms\service-cms`, branch `main`, HEAD `76389bd`), which is a verified ancestor of the dev branch — so `git diff 76389bd..HEAD` is the exact merge diff: **75 commits, 496 files (+68,219/−1,193), 52 new core migrations (2026-12 arc), 9 new API route mounts, the Edge Runtime workspace, and one new cron trigger + two queues.**

The plan contains an ordered break-risk report (R1–R11) with file-level evidence:

- **R1 (critical):** custom access token hook v2 changes every issued JWT — tenant claims now derive from the active `tenant_users` row (claim-less for members without active membership), plus `token_audiences` and PAT mint-intent consumption; the Supabase Auth hook must be switched to v2 as a deployment step.
- **R2 (critical):** hard tenancy cutover strips `is_super_admin()`/global content-admin reach from content RLS; `objects` gains tenant-scoped slug uniqueness and optimistic locking (duplicate-slug check required pre-merge); end-users lose direct table writes.
- **R3 (critical):** global default schema pages backfill re-stamps orphan pages with the owner's default workspace — changes existing cross-tenant page visibility.
- **R4/R6 (high):** new Cloudflare infrastructure (edge-sync + deploy-execution queues, hourly cron, `DURABLE_EXECUTION_RUNNER` workflow binding, BIPS provisioning) and the pg_net outbox flush secret that must be seeded in `system_config` post-deploy.
- **R5/R7/R8 (high):** legacy-token tolerance needs an owner-set cutoff date; plugin workspaces are untracked (prod must install the updated `pluradash` plugin and apply its migrations 036–049); ES256-only Edge Runtime is a deferred gate until the first prod customer Worker.
- **R9–R11 (medium/low):** API-token gating on schemas (default off), registration/sub-workspace onboarding changes, dev-dependency and tooling mechanics.

Plus: pre-merge data checks (duplicate slugs, orphan pages, membership-less users, pg_net availability), an ordered production runbook (backup → migrations → hooks:sync → auth-hook switch → secret seed → plugins → Cloudflare resources → deploy → state:recheck → smoke tests), and the rollback position (core migrations are idempotent but not backward-safe; rollback = backup restore + pinned Worker redeploy).

## Files Added

- `specs/plans/migration-prep.md`
- `specs/changes/2026-12-31-migration-prep-report.md`

## Files Changed

- `specs/plans/README.md` — registers the migration-prep plan.

## Impact analysis

- **Database:** none (this record is documentation only; the plan enumerates the 52 migrations for the future production application).
- **Runtime:** none.
- **API surface:** none.

## Verification

- Branch relationship proven: `git merge-base` of dev HEAD and the production checkout's `main` resolves to `76389bd` (main is an ancestor; histories are shared).
- Migration sets compared via `git ls-files` with consistent paths: dev is a strict superset (0 removals, 52 additions, `202612010001` → `202612300009`).
- Route-mount diff extracted from `api/index.ts` in both trees.
- Risk claims verified against the dev sources: hook v2 migration header (CI-6, mint intents), RLS cutover header (stripped arms, ordering constraint), global-schema backfill header (orphan stamping), `api/lib/auth.ts` legacy-window comment, `page_schema_api_token_required` default (`false`), queue/cron/Workflows bindings (`EDGE_SYNC_QUEUE`, `DEPLOY_EXECUTION_QUEUE`, `DURABLE_EXECUTION_RUNNER`, hourly cron in `wrangler.default.jsonc`), flush-secret lookup in `api/routes/edgeSync.ts` (`system_config.edge_sync.webhook_secret`), `functions/` diff (empty — Supabase edge functions unchanged), `@specy/edge-runtime` workspace resolution in `package-lock.json`.
- Documentation link and whitespace checks; `git diff --check` clean.

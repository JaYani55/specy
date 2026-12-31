# Platform & Infrastructure

Cross-cutting platform concerns: hosting, tenancy, core extensions.

**Current producer architecture:** start with [`../architecture/deploy-runtime.md`](../architecture/deploy-runtime.md) for deploy-path boundaries and [`../agents/AGENT-DEV-README.md`](../agents/AGENT-DEV-README.md) for the complete CLI guide.

| Document | Purpose |
|---|---|
| [`supabase-cloudflare-setup.md`](supabase-cloudflare-setup.md) | Supabase + Cloudflare Workers infrastructure setup guide |
| [`multi-tenancy.md`](multi-tenancy.md) | Multi-tenancy model and RLS policies |
| [`feature-flags.md`](feature-flags.md) | Client-side feature flags (Beta Features, Developer Mode) — localStorage contract, settings UI, plugin gating |
| [`core-extension-audio-queues-secrets.md`](core-extension-audio-queues-secrets.md) | AudioBlock content type, Cloudflare Queues, Secrets Store injection, programmatic object creation |
| [`email-delivery-queue.md`](email-delivery-queue.md) | Mail delivery queue: hybrid instant send + queue fallback, retry/backoff contract, pg_cron scheduling, tenant mail log |
| [`webhooks.md`](webhooks.md) | Outbound webhook subsystem: tenant-scoped subscriptions, signed deliveries (HMAC-SHA256), DB-backed delivery queue with mail-style retry contract, deliver_webhooks edge function |
| [`binding-management.md`](binding-management.md) | Binding Intent & Provisioning System (BIPS): per-environment plugin binding instances, resolution, provisioner, ledger, deployment paths |
| [`project-resource-bindings.md`](project-resource-bindings.md) | Customer-project resource bindings: provider-agnostic schema/RPCs, build-time provider registries, super-admin overview, PluraDash D1/GitHub lifecycle, deterministic artifact compilation and opt-in deploy receipts |
| [`deploy-execution-engine.md`](deploy-execution-engine.md) | Composable deploy execution: generic Core alias/policy/outbox/engine-RPC host, provider-registered aliases and Workflow/DO/HTTP engines, checkpoints, durable dispatch, persistence, archive limits, and CLI satellite contract; current development proof and open artifact-profile gates |
| [`core-projects.md`](core-projects.md) | Core project identity, nullable content scope, workspace RBAC, project APIs/UI, build-time hooks, archive/delete saga, dedicated project Edge-DB and blob runtime contracts |
| [`core-hooks-registry.md`](core-hooks-registry.md) | Core Hooks Registry: annotated hook-target constants in code (source of truth), `public.core_hooks` database projection, `npm run hooks:sync` backfill/--check/--lint, predev/prebuild dispatch lint, `GET /api/core-hooks`, `/admin/ui-hooks` admin page |
| [`db-snapshots.md`](db-snapshots.md) | Database snapshots (`/data/snapshots`) and critical action logs (`/data/logs`): snapshot/restore contract, setup TUI `DB Snapshots` menu |
| [`unified-setup-tui.md`](unified-setup-tui.md) | Unified `npm run setup` TUI: phase-aware dispatcher, integrity gate, installation/deployment state model |
| [`postgres-tests.md`](postgres-tests.md) | Postgres test suite: gitignored local integration tests against a live Supabase project (PAT-gated), runner + harness contract, setup TUI menu |
| [`logging-and-retention.md`](logging-and-retention.md) | Request/sync logging pipeline: config & schema caches, batched log writes, `agent_logs`/`sync_logs` retention cron, mail-queue cron noise reduction |

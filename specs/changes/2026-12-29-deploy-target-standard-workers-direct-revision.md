# 2026-12-29 — Deploy-target plan clarified for Standard Workers direct deployment

> **Implementation started later on 2026-12-29:** see
> `2026-12-29-deploy-target-standard-workers-adapter-spike.md` for the Phase-0
> JSON/beta adapter, tests, and remaining gates.

## Summary

Revised `specs/plans/deploy-target-bindings-implementation.md` using the
architect's Standard Workers clarification and verified the proposal against
Cloudflare's official documentation through the Cloudflare MCP documentation
tools.

The initial managed target is now `pluradash.cf_workers_direct`:

`immutable Snapshot → secretless build → Static Assets Upload Session →
immutable Worker Version → explicit Deployment → active readback → atomic Core
confirmation`.

WfP is no longer required for v1 and remains a future additive
`pluradash.cf_wfp_direct` provider. GitHub and PluraPi remain outside the new
managed critical path, while existing GitHub behavior stays as legacy
compatibility surface until explicit cutover.

The incorrectly rewritten related-contract links in the supplied draft were
restored to real repository-relative links. Cloudflare references now use the
documentation URLs returned by the MCP docs search rather than search-engine
URLs or unverified paths.

## Files Added

- `specs/changes/2026-12-29-deploy-target-standard-workers-direct-revision.md`
  (this record)

## Files Changed

- `specs/plans/deploy-target-bindings-implementation.md` — Standard Workers
  target, target-agnostic snapshots, execution kinds, provider version /
  deployment IDs, signed grants, API-adapter decision, direct uploader,
  rollback/retention rules, security invariants, phases, tests, and verified
  references.
- `specs/plans/README.md` — registers the Standard Workers revision.
- `specs/changes/2026-12-29-deploy-target-snapshot-direct-wfp-revision.md` —
  marks the interim WfP-only revision as superseded.
- `specs/changes/2026-12-29-deploy-target-composable-actions-model.md` — updates
  the older superseded record to point to the current Standard Workers record.

## Cloudflare Documentation Corrections

- **Two version-upload paths exist.** The current Infrastructure as Code guide
  recommends the newer Worker-resource/JSON version API
  (`/workers/workers/{workerId}/versions` with `modules.content_base64`),
  currently presented as beta Workers API. The older multipart
  `/workers/scripts/{scriptName}/versions` endpoint remains documented and
  supports assets and version annotations. The plan requires an explicit
  Phase-0 adapter/stability decision instead of assuming only one path.
- **Immediate multipart script upload is excluded.** `PUT /workers/scripts/
  {scriptName}` implicitly creates a version and deployment, so it cannot
  provide the required separate evidence steps.
- **IDs are mapped from verified responses.** Current IaC examples use
  `.result.id` for version and deployment IDs; `version_id` is the deployment
  request field. The plan does not assume every adapter uses identical response
  field names.
- **Active readback uses the deployment list.** The documented endpoint is
  `GET /workers/scripts/{scriptName}/deployments`; the plan no longer assumes an
  unverified `GET /deployments/{deploymentId}` endpoint exists.
- **Annotations are not assumed.** Version annotations are documented for the
  multipart Version Upload API. Deployment annotations were not found in the
  reviewed creation examples and were removed unless the selected OpenAPI
  schema proves them. Correlation does not depend on them.
- **Worker settings, version settings, and triggers are separated.** Routes,
  custom domains, workers.dev, cron, and queues require independent configuration
  and verification. A Workers Scripts token is not assumed to grant zone/route
  permissions.
- **Limits and pricing were verified.** Current docs list 100 Workers/account
  on Free and 500 on Paid with a limit-increase process, Workers Paid from USD
  5/month plus usage, and WfP Paid at USD 25/month plus usage. WfP documentation
  describes no per-account script limit for user Workers in a namespace.
- **Retention and rollback are conditional.** Cloudflare retains the 100 most
  recent versions and applies separate 30-day/currently-deployed rules.
  Rollbacks can be blocked by changed/deleted bindings and Durable Object
  lifecycle changes. Fast version reuse therefore requires retention, resource,
  runtime-policy, and provider-readback checks.
- **Propagation is not instantaneous or globally atomic.** In-flight requests
  may finish on the prior version and older pages can request assets from another
  version. Version-skew testing and independent live verification are required.
- **Unsupported WfP comparison removed.** The claim that WfP etags/IDs
  necessarily repeat and cannot provide per-deploy evidence was not substantiated
  by the reviewed docs. Future WfP correlation remains an adapter-design task.

## Additional Contract Corrections

- Target-agnostic snapshot intake records `manifest_hash` and `has_package_json`
  neutrally and applies target rules at execution creation. The strict intake
  profile remains intentional; future BYO-CI needing Wrangler/workflow files
  requires a separately versioned profile and threat review.
- Snapshot reuse, bundle reuse, and provider-version reuse are distinguished.
  Cross-target bundle reuse requires a compatible build profile and a new
  target-specific receipt; provider-version reuse additionally requires the same
  Worker, retention, compatible resources, and matching runtime policy.
- The deployer—not Core—computes and attests `runtimePolicyHash`, avoiding a D10
  boundary violation. Core stores the attested hash and supplies only the prior
  ledger value for later version-reuse comparison.
- Signed grants now include operation scopes, `iat`/`exp`, `jti`, and `kid`, with
  replay protection and redaction. Separate deployment also requires a
  plugin-scoped DB role/broker; copying the current shared admin client is not
  considered isolation.
- `execution_kind` distinguishes deploy/retry/promote/rollback. Only retry on the
  same target increments `attempt`; promote and rollback start at 1 with a
  parent execution and a fresh provider deployment ID.
- Version/deployment IDs are attached through generation-fenced non-success RPCs
  as soon as they are known. Lost responses and post-mutation confirmation
  failures enter reconciliation rather than causing blind duplicate deploys.

## Impact Analysis

- **Database:** no migration created or applied. Future additive snapshots,
  executions, outbox records, provider version/operation/runtime-policy fields,
  and `last_confirmed_deployed_at` remain proposed. History remains
  restrict-delete and requires a project-delete saga update.
- **Runtime:** no runtime code changed. Standard Workers direct upload, the
  selected API adapter, build container, durable dispatcher, and separate
  deployer all remain implementation work.
- **API surface:** no endpoint changed. Snapshot/execution/reconcile/internal
  confirmation routes are proposals only.
- **Compatibility:** receipt v2 and existing GitHub compilation/merge behavior
  remain legacy surface during coexistence. WfP is deferred, not removed from
  the possible future provider ecosystem.
- **Security:** signed, scoped grants, plugin-scoped resource access, secretless
  builds, hashed revisions, active readback, runtime-policy checks, and
  retention/binding-aware rollback are mandatory.
- **Frontend:** no UI changed; execution UI remains gated on measured bundle
  headroom.

## Validation

- Queried official Cloudflare documentation through `mcp__cloudflare_docs` for
  version upload, deployment creation/listing, assets direct upload, metadata
  and annotations, beta Workers API, readback, rollback/retention, version skew,
  token permissions, custom domains, platform limits, and Workers/WfP pricing.
- All **62 relative links** across the plan, index, and three change records
  resolve to existing repository files. The plan contains no search-engine or
  placeholder related-contract links.
- All **19 external Cloudflare documentation URLs** in the plan returned HTTP
  **200** when checked directly.
- Focused existing tests: **35/35 passed** across `projectBindings`,
  `coreMigrations`, `catalogueEligibilityConsistency`, and
  `frontendBundleBudget`.
- `git diff --check` passes.
- Documentation-only change: no full application build, application code change,
  migration, live Cloudflare
  request, package publication, container, or production deployment was run.

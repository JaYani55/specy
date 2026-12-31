# Field Notes producer pilot — run report

**Date:** 2026-12-30 (updated 2026-12-31)

**Status:** development deployment and authenticated community proof working; one-use manual-test invitation ready

**Architecture:** [`producer-runtime-configuration.md`](producer-runtime-configuration.md)

**Change record:** [`../changes/2026-12-30-producer-deployment-review-hardening.md`](../changes/2026-12-30-producer-deployment-review-hardening.md)

**Follow-ups:** [`../changes/2026-12-31-es256-edge-runtime-cutover.md`](../changes/2026-12-31-es256-edge-runtime-cutover.md) · [`../changes/2026-12-31-registration-acceptance-idempotency.md`](../changes/2026-12-31-registration-acceptance-idempotency.md)

## 1. Objective and scope

The pilot set out to make a real developer-agent workflow reproducible across project navigation, bootstrap, bindings, compilation, deployment, content delivery, and authenticated community features.

The implementation uses:

- Core/Supabase for projects, access, schemas, pages, aggregates, grants, and registration links;
- a Specy project `APP_DB` binding for the dedicated project Edge-DB;
- fieldnotes-owned D1 tables only for guestbook profiles/pins, comments, event registrations, and OAuth client/state records;
- existing Specy OAuth and registration-link APIs;
- the existing PluraDash producer/deployment provider rather than a parallel deployment system.

No custom Supabase community tables, arbitrary D1 SQL endpoint, manual Cloudflare resource bindings, or direct Wrangler edits were introduced.

## 2. Run performed

1. Selected the workspace/project and bootstrapped the stable tracked design.
2. Moved legacy environment mappings into ignored runtime state.
3. Registered the project App and dedicated Edge-DB through the existing Specy workflows.
4. Compiled bindings and generated runtime configuration through `specy compile`.
5. Ran clean Node 22 producer builds.
6. Uploaded separate Worker-module and static-asset archives with review source.
7. Rejected unsafe/incomplete artifacts during independent review, corrected them, and resubmitted new hashes.
8. Approved exact source/bundle/receipt hashes through the independent reviewer path.
9. Recovered failed dispatch/checkpoint states through the existing reviewer reconciliation route.
10. Completed deployment and promotion with active-readback confirmation.
11. Verified public content, community reads, D1 state, and OAuth discovery against the deployed Worker.
12. Replaced the development Edge Runtime with ES256-only version 0.4.0, including exact issuer validation and new package pins.
13. Reviewed and deployed the ES256 artifact through the independent hash-bound reviewer path with active readback.
14. Registered two distinct sub-tenant accounts through a per-registration invitation and completed OAuth consent, callback, cookie, refresh, replay-rejection, and logout flows.
15. Verified authenticated comments, distinct guestbook profiles and owner update/delete isolation, event registration idempotency/cancellation, and capacity release.
16. Created a separate one-use manual-test invitation and restored a clean state with zero profiles, comments, and event registrations.

## 3. Issues found and corrections

| Issue | Impact | Correction and proof |
|---|---|---|
| Review-window key mismatch | Execution insertion failed on a NOT NULL column. | Migration 005 aligned DTO/RPC mapping; applied and replayed. |
| Bundle identity too narrow | Source-only security fixes could not be resubmitted. | Migration 006 identifies target + bundle + source + receipt. |
| Local state in archives | `.wrangler`, `.astro`, and legacy mappings could enter review source. | Client/server exclusion rules and adversarial archive tests. |
| Astro chunk classification | Server chunks were treated as public assets. | Explicit `--modules` / `--assets` separation and module attestation. |
| Module MIME and layout | Cloudflare rejected the main module. | ES-module MIME normalization and entry-relative module rebasing. |
| Delayed outbox | Approved executions waited for hourly cron. | Immediate durable drain after committing; cron retained for recovery. |
| Invalid Workflow ID | `:generation` was rejected by Cloudflare. | Validated `executionId-generation` IDs. |
| Recovery-state rejection | `reconciliation_required` could not restart or persist evidence. | Migration 007 and policy-checked no-ID recovery. |
| Checkpoint evidence loss | Restarted attempt numbers collided and new evidence was dropped. | Migration 008 allocates a fresh attempt for conflicting evidence; identical retries remain no-ops. |
| Duplicate deterministic receipt | Server success followed by client write failure caused a retry conflict. | Migration 009 returns identical receipts after exact ownership/content comparison. |
| Windows read-only outputs | Recompilation failed with `EPERM`. | Atomic permission handling, backup/restore, and repeated-compile tests. |
| Illegal `fetch` receiver | Provider requests failed inside Workers. | Default fetch now calls `globalThis.fetch`. |
| Asset completion JWT | Intermediate buckets were required to return a final JWT. | Only the final bucket requires it; empty intermediate results are accepted. |
| D1 readback alias | `id` versus `database_id` caused false drift. | Canonical comparison with different-database rejection retained. |
| Confirmation ordering | Post-terminal checkpoint writes caused endless retries. | Evidence is persisted before confirmation. |
| Promotion identity | Parent deployment reuse violated operation-ID uniqueness. | Retries reuse deployments; promotions reuse only the parent version and create a distinct deployment. |
| Missing runtime mappings | Deployed content and OAuth calls failed. | Core-generated, receipt-hashed runtime artifact from authorized records. |
| Worker-to-Worker 404 | Customer Worker could not call Core on the same zone. | `global_fetch_strictly_public` added through the Specy target baseline/provider settings. |
| Blog `include` error | Ordinary pages received aggregate-only parameters. | Relations are included only when explicitly requested. |
| RS256-only runtime | Development Supabase issues ES256 tokens, so authenticated writes failed. | Edge Runtime 0.4.0 is ES256-only with exact issuer validation; no RSA rotation or weakened verification. |
| First-login tenant scope | New accounts initially landed in their bootstrapped personal workspace. | Core now authorizes the invitation before the runtime validates the refreshed token; the UI returns to the existing-member confirmation. |
| Duplicate membership lookup | Idempotency queries selected nonexistent `tenant_users.id` and ignored the error. | Real columns, complete link metadata, and explicit lookup errors; existing members can confirm after exhaustion. |
| Hidden form state | Author `display` rules overrode the HTML `hidden` attribute. | Global `[hidden] { display: none !important; }`; form visibility now matches the actual state. |
| Event mutation DTO | PUT/DELETE omitted the `event` object expected by the UI. | GET/PUT/DELETE now share `eventStatusDto`; focused tests added. |

## 4. New architecture implemented

The authoritative architecture is documented in [`producer-runtime-configuration.md`](producer-runtime-configuration.md). In summary:

```text
Tracked stable schema keys
  → CLI compile request
  → Core authorization and schema resolution
  → deterministic runtime-config.json
  → Receipt v3 + buildArtifactHashes
  → independent hash review
  → Specy binding revision resolution
  → deployment + active readback
```

Important properties:

- Core—not the CLI or a local `.env`—resolves environment-specific API slugs.
- Only global or project-assigned, registered schemas are mapped.
- Missing, pending, or ambiguous mappings fail compilation.
- The same receipt API origin is used for compile and runtime binding revision checks.
- Runtime configuration contains public API/auth settings only; no tokens, private keys, or signed media URLs.
- D1/R2 infrastructure remains on Specy project bindings with revision drift checks.
- Recovery is idempotent and evidence-led rather than a sequence of blind retries.

## 5. Live proof completed

- Latest deployment and promotion executions completed with active-readback confirmation.
- Exact source, bundle, and receipt hashes matched during independent review.
- The immutable manifest contains 43 Worker modules and 15 static assets with complete relative imports.
- Both `nodejs_compat` and `global_fetch_strictly_public` are present.
- Blog and consultancy detail pages return **200**.
- Guestbook, comment, and event-registration read APIs return **200**.
- OAuth login returns an Authorization Code + PKCE redirect with client ID, state, challenge, and **S256**.
- D1 contains the expected migration ledger and all six fieldnotes-owned tables with the manifest checksum.
- Unauthenticated mutations return **401/403** as appropriate.
- Review found no local cache files, private keys, JWTs, signed media URLs, or legacy environment identifiers.
- Latest reviewed execution `2ffe91d4-5824-4823-b4c7-1ba70bbe9951` completed with `readback-verified`.
- Two distinct sub-tenant accounts completed registration and OAuth, including callback replay rejection, HttpOnly/Secure/SameSite=Lax cookies, refresh, and logout.
- Authenticated comment creation and redacted public DTOs passed.
- Distinct map profiles, owner updates, and owner-delete isolation passed; disposable profiles were removed afterward.
- Event registration was idempotent, cancellation released capacity, and the event mutation DTO matched the UI contract.
- The manual-test site was reset to zero profiles, comments, and event registrations; disposable invitations were revoked.

## 6. Verification gates

| Gate | Result |
|---|---|
| Core tests, before and after production build | **1026/1026** |
| CLI tests | **91/91** |
| PluraDash tests | **137/137** |
| Root UI tests | **49/49** |
| Field Notes tests | **16/16** |
| Frontend typecheck and production build | Passed |
| Field Notes Astro check | 0 errors; 2 test-only hints |
| ESLint | 0 errors; 11 pre-existing warnings |
| API typecheck | 64 known unrelated diagnostics; none in touched files |
| Migrations 005–009 | Applied and replayed successfully on development |
| CLI pack dry-run | Passed; version remains 0.1.0 / protocol 1 |
| Documentation links and `git diff --check` | Passed |

## 7. Remaining blockers and decisions

### A. Signing algorithm — resolved and verified

Edge Runtime **0.4.0** now accepts **ES256 only**, with exact issuer validation, strict EC P-256 JWK selection, raw JWS signature verification, and key-rotation refresh. RS256 is rejected without a compatibility fallback. No RSA rotation was needed and no verification check was weakened.

The following now have live browser proof:

- distinct sub-tenant registrations and guestbook profiles, owner-only update/delete behavior, and redacted public DTOs;
- authenticated comments;
- registration idempotency, cancellation, and capacity release;
- complete browser OAuth callback, HttpOnly/Secure/SameSite=Lax cookies, refresh, replay rejection, and logout.

Waitlist-specific and full-event operational behavior remains a separate test gate; it is not claimed proven by this run.

### B. Guided baseline configuration

Compatibility and subdomain changes currently require careful preservation of existing target configuration and correct baseline hashing. A guided CLI baseline editor with server-side hash sealing remains necessary to remove manual friction. Ad-hoc Cloudflare configuration is not an acceptable substitute.

### C. Public package reproducibility

`@specy/edge-runtime@0.4.0` still uses a temporary loopback npm mirror in the development lockfile. Clean installation works only while that mirror is available. Canonical registry publication or another owner-approved reproducible source remains open. The clean install also reports **22 dependency vulnerabilities** requiring separate triage.

### D. Operational rollout

Production release, restricted multi-user rollout, real GitHub flows, waitlist/full-event operations, versioned artifact/build profiles for additional deploy paths, and remaining R2 lifecycle/quota/expiry gates are not proven by this development pilot. Worker observability was also insufficient during diagnosis; safe request IDs and structured, redacted error evidence would reduce future agent friction.

## 8. Agent-experience conclusion

The main difficulty was the gap between mocked contracts and real Cloudflare/Supabase behavior. Module layout, MIME types, asset-response envelopes, compatibility flags, Workflow retry semantics, checkpoint identity, and signing algorithms became visible only during real deployment.

The revised path is substantially more reproducible: stable tracked inputs, Core-generated runtime configuration, deterministic compile retries, explicit module/asset separation, hash-bound review, and evidence-led recovery. The next work should prioritize guided baseline configuration, versioned artifact/build profiles for additional deploy paths, public package distribution, and the remaining operational tests—not more parallel infrastructure.

## 9. Manual test handoff

The verified site is `https://spc-f7f9123f1a80-01180dc70175-production.jay-rathjen55.workers.dev`. A separate one-use invitation was created for the owner’s manual run. Its bearer URL and step-by-step instructions are stored only in the Field Notes repository’s gitignored `.specy/cli/MANUAL_TEST.md`; the token is intentionally not copied into Core documentation. Disposable test invitations were revoked and the site starts with zero profiles, comments, and event registrations.

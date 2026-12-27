# 2026-12-27 — Core blob/runtime contract (Phase 7)

## Summary

Implemented the provider-agnostic external-deletion and blob runtime contracts
needed by the R2 follow-on. Core contains no Cloudflare/R2 vendor implementation.

## Files Added

- `specs/changes/2026-12-27-core-project-blob-contract.md`

## Files Changed

- `api/lib/bindingHooks.ts`, `bindingProviderValidation.ts` — optional explicit
  idempotent `deleteExternalResource()` provider contract
- `packages/edge-runtime/index.ts`, `package.json`, `README.md` — shared
  authenticator and server-side R2 adapter
- `package.json`, `package-lock.json` — `@specy/edge-runtime` `0.2.0`
- `tests/edgeRuntime.test.mjs`
- `specs/agents/edge-runtime.md`
- `specs/platform/core-projects.md`, `specs/platform/binding-management.md`
- `specs/plans/core-projects-resource-access.md`

## Impact Analysis

- **Provider contract:** external deletion is explicit and separate from detach;
  providers return evidence only after confirmation. Unknown/unsupported providers
  fail closed in the lifecycle saga.
- **R2 runtime:** shared JWT/JWKS authentication, tenant/project pins, operation
  allowlists (`read`/`list` default), relative-prefix allowlists and safe-key
  validation. Optional D1 config cross-check is supported.
- **Deployment boundary:** customer-repository `r2_buckets` remain separate from
  the Specy Worker's Core-owned BIPS `r2_buckets`. No plugin BIPS bucket intent
  was added.
- **Package:** version `0.2.0` includes D1 and R2 adapters. npm currently returns
  E404; publication or an approved mirror is still required for external builds.

## Lint conformance follow-up

`npm run lint` flagged two `no-control-regex` errors in the new safe-key/prefix
validation. Both now reject C0 controls and DEL by character code in a shared
`hasControlCharacter()` loop, keeping the R2 security behavior identical while
staying regex-clean. No rule suppressions were added.

## Verification

- R2 runtime allowlist, prefix, wrong-config and explicit opt-in tests passed;
  edge-runtime **9/9**, repeated three times.
- Full Core **941/941**, production build and bundle budgets passed.
- Real Cloudflare credentials/buckets and deployed allowed/denied operations
  remain unverified.

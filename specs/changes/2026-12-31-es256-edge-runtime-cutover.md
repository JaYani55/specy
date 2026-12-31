# ES256 Edge Runtime cutover

## Summary

Replaced the development Edge Runtime's RS256-only authenticator with an **ES256-only** contract in `@specy/edge-runtime` **0.4.0**. The new contract requires exact issuer validation, strict EC P-256 JWK selection, raw JWS ECDSA signatures, and JWKS refresh for unknown keys and rotation. RS256 is rejected without a compatibility fallback.

Generated D1/R2 adapters now carry `expectedIssuer` and pin version 0.4.0. Core authentication remains algorithm-agnostic through Supabase; no RSA key rotation was performed.

## Files Added

- `specs/changes/2026-12-31-es256-edge-runtime-cutover.md`

## Files Changed

- `packages/edge-runtime/index.ts`, `package.json`, and `README.md`
- `package.json` and `package-lock.json`
- `plugins/pluradash/api/bindings/cfD1Provider.ts` and `cfR2Provider.ts` (separate plugin repository)
- `plugins/specy-cli/tests/producer.test.mjs` (separate CLI repository)
- `tests/edgeRuntime.test.mjs`, `pluradashCfD1Provider.test.mjs`, `pluradashCfR2Provider.test.mjs`, and `projectBindings.test.mjs`
- `specs/agents/edge-runtime.md`, `specs/agents/README.md`, `specs/platform/project-resource-bindings.md`, and `specs/platform/core-projects.md`
- Field Notes runtime/adapter dependency files and documentation in the separate `fieldnotes-dev` repository

## Database impact

None. No migration was added or applied and no Supabase signing key was rotated.

## Runtime and API impact

- Customer Workers must use ES256 tokens with `kid`, exact `iss`, and an EC P-256 key.
- RS256, HS256, `none`, unexpected curves, mismatched key metadata, and malformed signature lengths fail closed.
- Generated adapters require `expectedIssuer`; version 0.4.0 is pinned through compile outputs and lockfiles.
- Core HTTP API shape is unchanged. The customer-Worker authentication contract is intentionally breaking during active development.

## Verification

- Focused Edge Runtime/provider/compiler tests: **43/43 passed**.
- Core suite after the cutover and registration fixes: **1026/1026 passed**.
- PluraDash: **137/137 passed**. CLI: **91/91 passed**. Root UI: **49/49 passed**.
- Field Notes: **16/16 passed**, Astro check with zero errors and two test-only hints, and clean Node 22 producer builds.
- Reviewed development deployments completed with `readback-verified`; bundles contain 43 Worker modules and 15 assets, exact generated-input hashes, issuer pins, and no RS256 implementation or credential material.
- Live browser acceptance passed for two distinct sub-tenants: registration/scope switching, OAuth callback/replay/refresh/logout, authenticated comments, map ownership/isolation, and event registration/idempotency/cancellation. The manual-test site was reset to zero profiles, comments, and registrations.

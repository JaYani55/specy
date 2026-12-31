# Specy Runtime / Specy CLI active-development plan

## Summary

Added the umbrella plan for the development-only Projects, Edge Runtime, PluraDash producer, CLI, and Field Notes slice. It records the current partially implemented baseline, the decision to switch `@specy/edge-runtime` outright to **ES256-only without an RS256 compatibility path**, and the remaining implementation, verification, distribution, and operational gates.

The plan also defines the deploy-path boundary: Core retains the generic identity/receipt/review/execution control plane, while each provider owns its versioned artifact/build profile, runtime adapter, credentials, readback, rollback, and trust topology. It requires independent per-path controllability and proof with a second target using a different artifact/build profile.

The plan now also records the completed ES256 implementation and Field Notes authenticated acceptance. Artifact/build-profile generalization, waitlist/full-event operations, canonical distribution, and production rollout remain open. Separate change records cover the implementation and registration fixes.

## Files Added

- `specs/plans/specy-runtime-specy-cli.md`
- `specs/changes/2026-12-31-specy-runtime-specy-cli-plan.md`

## Files Changed

- `specs/plans/README.md` — registers the new active-development umbrella plan.

## Impact analysis

- **Database:** none. No migration was added or applied.
- **Runtime:** the plan originally proposed a future Edge Runtime breaking change; version 0.4.0 now implements ES256-only authentication with exact issuer validation and regenerated development artifacts. Core authentication remains algorithm-agnostic through Supabase. Worker-specific compile/upload/CLI assumptions are documented, and versioned artifact/build profiles remain required before arbitrary deploy paths can be considered interchangeable.
- **API surface:** the implemented Edge Runtime contract intentionally rejects RS256 tokens. Future target discovery and CLI contracts must additively negotiate versioned artifact/build profiles while Core retains generic receipt/review/execution APIs and avoids vendor-specific branches.
- **Rollout:** no production use or production migration is authorized. Field Notes and all generated development artifacts were recertified after the ES256 implementation, and a separate one-use manual-test invitation is ready. Each deploy path must still support independent configuration, credential scope, disable/drain/upgrade controls, trust review, and teardown without affecting other paths.

## Verification

- Documentation relative-link and whitespace checks for the added/changed files.
- `git diff --check` for whitespace errors.
- Core **1026/1026**, Edge Runtime **13/13**, PluraDash **137/137**, CLI **91/91**, root UI **49/49**, and Field Notes **16/16** tests passed, along with clean Node 22 builds and two complete sub-tenant browser acceptance flows.

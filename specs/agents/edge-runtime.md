# `@specy/edge-runtime` — customer Worker contract

**Package:** `packages/edge-runtime` · **Version:** 0.3.0 · **Status:** implemented (dev)

Use this package inside a customer Worker, never in a browser. It turns native
D1/R2 bindings into authenticated, tenant/project-pinned Specy resources.
It does not call Specy to resolve identities or bindings at runtime. Optional
catalog callbacks call Specy only for shared quota accounting.

## Generated adapter

```ts
import { createSpecyD1Binding, type SpecyBindingEnv } from '@specy/edge-runtime';

export const createBinding = (env: SpecyBindingEnv) =>
  createSpecyD1Binding(env.APP_DB, {
    expectedTenantId: '<workspace-uuid>',
    expectedProjectId: '<core-project-uuid>',
    jwksUrl: 'https://<project>.supabase.co/auth/v1/.well-known/jwks.json',
    specyApiOrigin: 'https://<specy-worker-origin>',
  });
```

The Project Resource Bindings compiler generates this adapter, the central
`.specy/generated/runtime.ts` export, and the `package.json` dependency. Do not
hand-edit those generated files; change the binding/manifest and push again.

## Authentication

`authenticate(request)` requires:

- exactly one Bearer JWT with three parts;
- `alg = RS256` and a `kid` present in the cached JWKS;
- a valid RSASSA-PKCS1-v1_5 signature;
- acceptable `exp`/`nbf`/`iat` values and a lease no longer than one hour plus
  clock tolerance;
- `token_audiences` containing `specy-customer-app`;
- standard `aud` containing `authenticated`;
- `tenant_id` exactly equal to `expectedTenantId` and a non-empty `sub`;
- `_specy_project_config` values exactly matching `expected_tenant_id` and
  `expected_project_id` (missing or different pins fail closed).

JWKS is cached for five minutes by default and refreshed once after a signature
failure or key rotation. `fetchFn`, `now`, and `jwksCacheTtlMs` are injectable
for deterministic tests. JWTs are leases, not revocation lists: suspension and
role changes apply at the next token mint, so keep token lifetimes short.

## Content authorization

`listPages`, `getPage`, `listObjects`, and `getObject` enforce all of the
following in SQL and again in JavaScript:

- exact tenant, `status = 'published'`, and shared-or-pinned-project scope
  (`project_id IS NULL OR project_id = expectedProjectId`);
- identity objects passed back into D1 methods must match the generated
  tenant/project pin;
- object `api_enabled` and public `requires_auth` rules;
- explicit `_specy_entry_grants` for tenant, role, user, or sub-workspace
  grantees;
- sub-workspace ownership for `visibility = 'sub_tenant'`;
- mandatory explicit grants for root rows with `visibility = 'granted'`.

Other tenants' rows and ungranted root rows fail closed. A grant never broadens
access beyond the authenticated identity's tenant.

## Read projection

Object `data` is projected **inside the worker before the response**:

- root members and tenant admins receive full data after entity authorization;
- other identities receive the union of matching
  `_specy_role_policies.read_paths_json` entries for their roles and scope;
- an empty path set denies field access by default;
- JSON Pointer escaping (`~0`, `~1`), nested objects, and arrays are supported.

Unprojected payloads must never be sent to a browser. Keep the D1 binding and
this package server-side.

## R2 adapter

`createSpecyR2Binding` uses the same authenticator and adds server-side operation
and key-prefix allowlists. `read` and `list` are the only default operations;
the default prefix is `tenants/<tenant>/projects/<project>/`. Write/delete and
shared prefixes require explicit configuration. Keys reject absolute paths,
backslashes, control characters and `..` segments. `configDatabase` can
cross-check the same D1 project config when available. Raw buckets and object
bodies must never be exposed to browsers.

### Shared storage catalog (0.3.0)

Write/delete-enabled adapters may receive a `catalog` implementation. `put`
reserves owner/workspace quota before the native write, finalizes after confirmed
success, and releases after failure. `delete` performs native deletion first and
then reconciles the catalog row so usage is freed exactly once.
`createHttpSpecyR2Catalog` forwards the customer Authorization header to the
PluraDash reservation endpoints; object bytes never pass through Core. Read/list
behavior is unchanged when no catalog is configured.

## Verification

`tests/edgeRuntime.test.mjs` contains **11 passing tests** using real RS256
signatures and in-memory D1/R2 doubles. Coverage includes valid/tampered/expired
tokens, wrong tenant/audience, wrong project config, two-project isolation,
grants, sub-workspace isolation, root/full reads, restricted read paths,
pointer escaping, R2 prefix/operation denial, catalog reserve/finalize/release,
delete reconciliation, and HTTP catalog identity forwarding.
Live Cloudflare D1/R2 and a deployed customer Worker remain unverified.

# `@specy/edge-runtime` — customer Worker contract

**Package:** `packages/edge-runtime` · **Version:** 0.1.0 · **Status:** implemented (dev)

Use this package inside a customer Worker, never in a browser. It turns a
native D1 binding into an authenticated, tenant-pinned Specy content reader.
It does not call Specy to resolve bindings at runtime.

## Generated adapter

```ts
import { createSpecyD1Binding, type SpecyBindingEnv } from '@specy/edge-runtime';

export const createBinding = (env: SpecyBindingEnv) =>
  createSpecyD1Binding(env.APP_DB, {
    expectedTenantId: '<workspace-uuid>',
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
- `tenant_id` exactly equal to `expectedTenantId` and a non-empty `sub`.

JWKS is cached for five minutes by default and refreshed once after a signature
failure or key rotation. `fetchFn`, `now`, and `jwksCacheTtlMs` are injectable
for deterministic tests. JWTs are leases, not revocation lists: suspension and
role changes apply at the next token mint, so keep token lifetimes short.

## Content authorization

`listPages`, `getPage`, `listObjects`, and `getObject` enforce all of the
following in SQL and again in JavaScript:

- exact tenant and `status = 'published'`;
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

## Verification

`tests/edgeRuntime.test.mjs` uses real RS256 signatures and an in-memory D1
double to cover valid/tampered/expired tokens, wrong tenant/audience, grants,
sub-workspace isolation, root/full reads, restricted read paths, and pointer
escaping. Live Cloudflare D1 and a deployed customer Worker remain unverified.

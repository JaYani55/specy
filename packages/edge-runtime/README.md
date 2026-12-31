# @specy/edge-runtime

Customer-worker primitives for native Specy D1 and R2 bindings. Version `0.4.0`.

## D1

```ts
import { createSpecyD1Binding, type SpecyBindingEnv } from '@specy/edge-runtime';

export const createBinding = (env: SpecyBindingEnv) =>
  createSpecyD1Binding(env.APP_DB, {
    expectedTenantId: '<workspace-uuid>',
    expectedProjectId: '<core-project-uuid>',
    expectedIssuer: 'https://<supabase-project>.supabase.co/auth/v1',
    jwksUrl: 'https://<supabase-project>.supabase.co/auth/v1/.well-known/jwks.json',
    specyApiOrigin: 'https://<specy-worker-origin>',
  });
```

- `authenticate(request)` requires an ES256 Bearer JWT with `kid`, a valid
  EC P-256 signature, an exact `iss` match for `expectedIssuer`, acceptable
  time window, `token_audiences` containing
  `specy-customer-app`, standard `aud` containing `authenticated`, and `tenant_id`
  exactly matching `expectedTenantId`.
- `_specy_project_config` must contain matching `expected_tenant_id` and
  `expected_project_id` values. Missing or different pins fail closed.
- Dedicated project databases contain shared rows (`project_id IS NULL`) plus the
  pinned project's rows. Every page/object/grant query enforces that scope in SQL
  and again in the entity authorization helper.
- `listPages` / `getPage` and `listObjects` / `getObject` enforce tenant,
  publication, entry-grant, and sub-workspace visibility. Root objects with
  `visibility = 'granted'` always require an explicit grant.
- Object data is projected in the worker, never in the browser. Root members and
  tenant admins receive full reads; other roles receive the union of their
  matching `_specy_role_policies.read_paths_json` entries. Empty path sets deny
  field access by default.
- Identity objects passed back into D1 methods must match the generated
  tenant/project pin; arbitrary identity objects are rejected.

## R2

```ts
import { createSpecyR2Binding } from '@specy/edge-runtime';

export const createBinding = (env: SpecyBindingEnv) =>
  createSpecyR2Binding(env.PROJECT_FILES, {
    expectedTenantId: '<workspace-uuid>',
    expectedProjectId: '<core-project-uuid>',
    expectedIssuer: 'https://<supabase-project>.supabase.co/auth/v1',
    jwksUrl: 'https://<supabase-project>.supabase.co/auth/v1/.well-known/jwks.json',
    // Optional least-privilege grants; defaults are read/list only.
    allowedOperations: ['read', 'list'],
    // Defaults to tenants/<workspace>/projects/<project>/ only.
    allowedPrefixes: ['tenants/<workspace>/projects/<project>/'],
    // Optional when the customer Worker also binds the config D1 database.
    configDatabase: env.CONFIG_DB,
  });
```

R2 methods (`get`, `put`, `delete`, `list`) authenticate the request on every
operation and enforce:

- the same JWT/JWKS/audience/tenant contract as D1;
- the generated project pin and, when `configDatabase` is supplied, matching
  `_specy_project_config` values;
- explicit operation allowlists (`read`/`list` by default);
- explicit relative key-prefix allowlists (only the project namespace by default);
- safe keys without absolute paths, backslashes, control characters or `..` segments.

The adapter is a **server-side** primitive. Never expose the bucket, this adapter,
or raw object bodies to a browser. Shared prefixes and write/delete operations
require explicit configuration; they are not enabled implicitly.

### Storage catalog

Write/delete-enabled bindings can configure `catalog` or
`createHttpSpecyR2Catalog`. Writes reserve shared owner/workspace quota before
the native operation, finalize after success, and release after failure. Deletes
reconcile the catalog after native deletion. The HTTP adapter forwards the
customer Authorization header to PluraDash; object bytes never pass through Core.
Read/list behavior is unchanged without a catalog.

## Shared guarantees

- JWKS responses are cached for five minutes by default and refreshed once on
  signature failure or key rotation. `fetchFn`, `now`, and `jwksCacheTtlMs` are
  injectable for tests.
- The packages perform no identity/binding-resolution calls to Specy at runtime.
  JWKS is cached. Optional catalog callbacks call Specy only for quota accounting.
- Access checks are not a substitute for keeping native bindings server-side.
  Never expose a raw D1/R2 handle to a browser.
- JWTs are leases, not revocation lists. Suspension and role changes are reflected
  at the next token mint; use short-lived tokens.
- Generated adapters must retain expected tenant/project IDs and audience checks.
  Removing them is an unsupported and insecure configuration.

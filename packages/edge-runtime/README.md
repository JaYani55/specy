# @specy/edge-runtime

Customer-worker primitives for native Specy D1 bindings. Version `0.1.0`.

## Contract

```ts
import { createSpecyD1Binding, type SpecyBindingEnv } from '@specy/edge-runtime';

export const createBinding = (env: SpecyBindingEnv) =>
  createSpecyD1Binding(env.APP_DB, {
    expectedTenantId: '<workspace-uuid>',
    jwksUrl: 'https://<supabase-project>.supabase.co/auth/v1/.well-known/jwks.json',
    specyApiOrigin: 'https://<specy-worker-origin>',
  });
```

- `authenticate(request)` requires an RS256 Bearer JWT with `kid`, a valid
  signature, acceptable time window, `token_audiences` containing
  `specy-customer-app`, standard `aud` containing `authenticated`, and
  `tenant_id` exactly matching `expectedTenantId`.
- JWKS responses are cached for five minutes by default and refreshed once on
  signature failure or key rotation. `fetchFn`, `now`, and `jwksCacheTtlMs` are
  injectable for tests.
- `listPages` / `getPage` and `listObjects` / `getObject` enforce tenant,
  publication, entry-grant, and sub-workspace visibility in both SQL and JS.
  Root objects with `visibility = 'granted'` always require an explicit grant.
- Object data is projected in the worker, never in the browser. Root members
  and tenant admins receive full reads; other roles receive the union of their
  matching `_specy_role_policies.read_paths_json` entries. Empty path sets deny
  field access by default.

The package performs **no binding-resolution calls to Specy** at runtime. D1 is
accessed through the native binding supplied by the customer Worker. JWKS is
the only identity-network dependency and is cached.

## Security notes

- Access checks are not a substitute for keeping the D1 binding server-side.
  Never expose the native binding or this package's raw database handle to a
  browser.
- JWTs are leases, not revocation lists. Suspension and role changes are
  reflected at the next token mint; use short-lived tokens.
- Generated adapters must retain `expectedTenantId` and the audience checks.
  Removing them is an unsupported and insecure configuration.

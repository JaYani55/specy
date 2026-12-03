# Auth & Authorization

| Document | Purpose |
|---|---|
| [`authentication-authorization.md`](authentication-authorization.md) | Supabase Auth model, roles, RLS-backed authorization, token lifecycle |
| [`api-tokens.md`](api-tokens.md) | Self-service API tokens (PATs): creation, exchange, MCP tools, guardrails |
| [`rbac-two-tier-tenancy.md`](rbac-two-tier-tenancy.md) | Two-tier tenancy (sub-tenants), scoped roles in JWT, audience enforcement, PAT pinning, support grants, hard multi-tenancy cutover |
| [`oauth-mcp-authentication.md`](oauth-mcp-authentication.md) | OAuth 2.1 (Authorization Code + PKCE) for programmatic MCP clients |
| [`plugin-claims.md`](plugin-claims.md) | Plugin-declared custom JWT claims: declaration, resolver contract, mint-time merge, runtime dispatch |

Related: [`../agents/r2-file-storage.md`](../agents/r2-file-storage.md) §2 (which token to use for storage API calls).

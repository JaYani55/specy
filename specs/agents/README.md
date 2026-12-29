# Agent Experience

Everything an AI agent or external microservice needs to integrate with Specy.

| Document | Purpose |
|---|---|
| [`mcp-exposition.md`](mcp-exposition.md) | MCP server, spec/tool registry, and exposure model |
| [`plugin-hooks.md`](plugin-hooks.md) | Full plugin hook target reference: contracts, dispatch points, context shapes, status |
| [`agent-system-prompt.md`](agent-system-prompt.md) | The Specy agent system prompt |
| [`oauth-unified-authentication.md`](oauth-unified-authentication.md) | Implementing OAuth in another microservice for unified authentication (client + resource-server guide, claim contract) |
| [`frontend-integration-manifest.md`](frontend-integration-manifest.md) | Manifest contract for frontend integrations |
| [`product-catalogue-integration.md`](product-catalogue-integration.md) | Product-schema setup, aggregate MCP/REST operations, and safe public product delivery |
| [`event-catalogue-integration.md`](event-catalogue-integration.md) | Event schema setup, dashboard event-page workflow, tenant safeguards, and public event includes |
| [`frontend-prompt-specs.md`](frontend-prompt-specs.md) | Prompt specs served via `/api/specs` for frontends |
| [`r2-file-storage.md`](r2-file-storage.md) | Unified R2 file & media storage: API vs. binding decision, auth, DB schema, key conventions |
| [`plurapi-file-sync-integration.md`](plurapi-file-sync-integration.md) | Handoff spec for PluraPi: workspace file sync endpoints, auth, workflows, error recovery |
| [`pluradash-apps-integration.md`](pluradash-apps-integration.md) | Handoff spec for consuming apps: `/apps*` endpoints (listing, deploy state via `/apps/info`, launch, deploy), data models, auth, deploy-state machine, client workflows |
| [`plurapi-merge-conflict-handoff.md`](plurapi-merge-conflict-handoff.md) | Migration handoff for concurrent workspace sessions: conflict loop, session-scoped staging, new endpoints/error codes, MCP tools, deploy divergence |
| [`plurapi-agent-bridge.md`](plurapi-agent-bridge.md) | **Canonical entry point** — PluraDash ⇄ PluraPi-Sessions bridge: build feedback to agent sessions, agent-session overview, configuration, and triage playbook (router-404 vs. DO-miss) |
| [`database-integration.md`](database-integration.md) | Database layer overview (Supabase client, core tables) and the dedicated-schema rule for plugin databases |
| [`unified-secrets-storage.md`](unified-secrets-storage.md) | Secrets storage via Cloudflare (Secrets Store bindings, Worker secrets) and encrypted managed secrets |
| [`n8n-integration.md`](n8n-integration.md) | n8n community node package (`n8n-nodes-specy`): full REST resource/operation matrix, signed webhook trigger, auth and error semantics |
| [`edge-runtime.md`](edge-runtime.md) | `@specy/edge-runtime` customer-Worker contract: generated D1 adapters, RS256/JWKS authentication, tenant/audience pinning, entry grants, sub-workspace visibility and server-side read-path projection |
| [`producer-cli.md`](producer-cli.md) | `@specy/cli` satellite package: first-run issuer configuration, OAuth+PKCE/PAT, target discovery/configuration, compile/build/upload, promotion/rollback, watch, packaging and verification |

Related: token acquisition is covered in
[`../auth/oauth-mcp-authentication.md`](../auth/oauth-mcp-authentication.md).

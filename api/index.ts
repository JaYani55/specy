import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Env, ScheduledEvent, ExecutionContext } from './lib/supabase';
import schemas from './routes/schemas';
import health from './routes/health';
import logs from './routes/logs';
import mcpRoute from './routes/mcp';
import secretsRoute from './routes/secrets';
import configRoute from './routes/config';
import mediaRoute from './routes/media';
import accountsRoute from './routes/accounts';
import authRoute from './routes/auth';
import visibilityRoute from './routes/visibility';
import pluginsRoute from './routes/plugins';
import formsRoute from './routes/forms';
import mailRoute from './routes/mail';
import objectsRoute from './routes/objects';
import specsRoute from './routes/specs';
import tokensRoute from './routes/tokens';
import publishTokensRoute from './routes/publishTokens';
import webhooksRoute from './routes/webhooks';
import edgeSyncRoute from './routes/edgeSync';
import coreHooksRoute from './routes/coreHooks';
import runtimeHooksRoute from './routes/runtimeHooks';
import runtimeActionsRoute from './routes/runtimeActions';
import knowledgeBase from './routes/knowledgeBase';
import products from './routes/products';
import subTenantsRoute from './routes/subTenants';
import selfWorkspacesRoute from './routes/selfWorkspaces';
import tenantRolesRoute from './routes/tenantRoles';
import tenantRegistrationRoute from './routes/tenantRegistration';
import entryGrantsRoute from './routes/entryGrants';
import adminBindingsRoute from './routes/adminBindings';
import projectsRoute from './routes/projects';
import repositorySnapshotsRoute from './routes/repositorySnapshots';
import deployExecutionsRoute from './routes/deployExecutions';
import { drainDeployExecutionOutbox, handleDeployExecutionBatch } from './lib/deployExecutionDispatcher';
import { mountPluginRoutes } from './plugin-routes';
import { getRegisteredApiPluginHooks } from './plugin-hooks';
import { agentLogger } from './middleware/agentLogger';
import { QUEUE_MESSAGE_HOOK, SYSTEM_SCHEDULED_HOOK, type QueueMessageHookContext, type ScheduledHookContext } from './lib/queueHooks';
import { drainEdgeSyncOutbox } from './lib/queueEvents';
import { getPublicUrlConfig } from './lib/systemConfig';
import { BindingValidationError } from './lib/bindingValidation';

import { formsWithMeta, handleFormReminders } from './routes/forms';
import { objectsWithMeta } from './routes/objects';
import { injectMetaTags, MetaTags } from './lib/htmlTemplate';

const app = new Hono<{ Bindings: Env }>();

// SPA Asset Interceptor
app.get('*', async (c, next) => {
  const url = new URL(c.req.url);
  const path = url.pathname;

  // Skip API, MCP, well-known paths, and OAuth callback
  if (path.startsWith('/api/') || path.startsWith('/mcp') || path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
    return next();
  }

  // Intercept share pages for Forms and Objects (including short versions)
  // Supported subpaths like /results are also intercepted to ensure SEO metadata
  const formShareMatch = path.match(/^\/(?:forms\/share|s)\/([^/]+)\/([^/]+)(?:\/.*)?$/);
  const objectShareMatch = path.match(/^\/(?:objects\/share|o)\/([^/]+)\/([^/]+)(?:\/.*)?$/);

  if (formShareMatch || objectShareMatch) {
    const assets = c.env.ASSETS;
    if (!assets) return next();

    try {
      // For share pages, we ALWAYS want to serve index.html with injected metadata
      // because SPA assets binding in wrangler might return a 200 index.html 
      // without metadata or a 404/not-found.
      const indexResponse = await assets.fetch(new Request(new URL('/index.html', url).toString()));
      if (!indexResponse.ok) return next();
      
      const html = await indexResponse.text();
      let meta: MetaTags = { 
        title: 'Pluracon Service', 
        description: 'Pluracon Platform',
        origin: url.origin
      };

      if (formShareMatch) {
        const [_, tenantName, shareSlug] = formShareMatch;
        const data = await formsWithMeta(c.env, tenantName, shareSlug);
        if (data) {
          meta = { 
            ...meta,
            title: data.name, 
            description: data.description || 'Teilnahme an der Umfrage/Formular',
            image: data.image,
            type: 'article'
          };
        }
      } else if (objectShareMatch) {
        const [_, tenantName, shareSlug] = objectShareMatch;
        const data = await objectsWithMeta(c.env, tenantName, shareSlug);
        if (data) {
          meta = { 
            ...meta,
            title: data.name, 
            description: data.description || 'Detaillierte Informationen ansehen',
            image: data.image,
            type: 'article'
          };
        }
      }

      return c.html(injectMetaTags(html, meta));
    } catch (e) {
      console.error('SPA Metadata Injection Error:', e);
    }
  }

  return next();
});

// CORS — allow CMS and any frontend to call the API
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id'],
  exposeHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
}));

// Root — single entry point for agents, links to discovery + MCP
app.get('/', (c) => {
  return getPublicUrlConfig(c.env, new URL(c.req.url).origin).then(({ publicUrl: baseUrl }) => c.json({
    service: 'specy-api',
    status: 'ok',
    timestamp: new Date().toISOString(),
    endpoints: {
      schemas: `${baseUrl}/api/schemas`,
      products: `${baseUrl}/api/products`,
      specs: `${baseUrl}/api/specs`,
      objects: `${baseUrl}/api/objects`,
      plugins: `${baseUrl}/api/plugins`,
      mcp: `${baseUrl}/mcp`,
      mcp_discovery: `${baseUrl}/.well-known/mcp.json`,
    },
    description: 'Start at /api/specs for unified agent-readable tool discovery, /api/schemas for schema-centric discovery, or connect via /mcp for MCP tool integration.',
  }));
});

app.get('/.well-known/mcp.json', (c) => {
  return getPublicUrlConfig(c.env, new URL(c.req.url).origin).then(({ publicUrl: baseUrl }) => c.json({
    name: 'specy',
    description: 'Specy MCP server exposed over Streamable HTTP for schema discovery, spec discovery, and frontend registration workflows.',
    version: '1.0.0',
    documentation_url: `${baseUrl}/specs/agents/mcp-exposition.md`,
    server: {
      url: `${baseUrl}/mcp`,
      transport: 'streamable-http',
      protocol: 'mcp',
      capabilities: {
        tools: true,
        resources: false,
        prompts: false,
      },
    },
    discovery: {
      root_url: `${baseUrl}/`,
      specs_url: `${baseUrl}/api/specs`,
      schemas_url: `${baseUrl}/api/schemas`,
    },
    tools: [
      'create_schema',
      'start_schema_registration',
      'create_page',
      'list_available_tools',
      'get_spec_definition',
      'list_schemas',
      'get_schema_spec',
      'register_frontend',
      'check_health',
      'list_objects',
      'get_object',
      'specy_pages_schemas_list',
      'specy_pages_schemas_get',
      'specy_pages_schemas_list_pages',
      'specy_pages_schemas_get_page',
      'specy_pages_schemas_create_page',
      'specy_pages_schemas_update_page',
      'specy_pages_schemas_update_system_data',
      'specy_pages_schemas_update_definition',
      'specy_pages_schemas_replace_frontend_targets',
      'specy_products_list',
      'specy_products_create',
      'specy_products_get',
      'specy_products_update',
      'specy_products_publish',
      'specy_products_archive',
      'specy_products_delete',
      'specy_products_reassign_schema',
      'agent_tokens_create',
      'agent_tokens_list',
      'agent_tokens_revoke',
    ],
    authentication: {
      required: true,
      mode: 'OAuth 2.1 Authorization Code + PKCE managed by the MCP client',
      protected_resource_metadata: `${baseUrl}/.well-known/oauth-protected-resource`,
    },
  }));
});

// RFC 9728 — OAuth 2.0 Protected Resource Metadata.
// MCP clients discover the authorization server (Supabase Auth OAuth 2.1) here
// after receiving a 401 with a WWW-Authenticate resource_metadata challenge.
app.get('/.well-known/oauth-protected-resource', (c) => {
  const requestOrigin = new URL(c.req.url).origin;
  const supabaseUrl = (c.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  return getPublicUrlConfig(c.env, requestOrigin).then(({ publicUrl }) => c.json({
    // RFC 9728 requires an exact match with the protected resource URL used
    // by MCP clients. The protected resource is /mcp, not the site origin.
    resource: `${publicUrl}/mcp`,
    authorization_servers: supabaseUrl ? [`${supabaseUrl}/auth/v1`] : [],
    authorization_server_metadata: supabaseUrl
      ? `${supabaseUrl}/.well-known/oauth-authorization-server/auth/v1`
      : null,
    bearer_methods_supported: ['header'],
    resource_documentation: `${publicUrl}/.well-known/mcp.json`,
  }));
});

// Logging middleware — logs ALL API and MCP requests (skips /api/schemas/logs internally)
app.use('/api/*', agentLogger);
// /mcp/* also matches the root /mcp in Hono, so mounting both patterns would
// write duplicate agent_logs rows for every JSON-RPC request.
app.use('/mcp/*', agentLogger);

// OAuth callback — displays the authorization code to the user
app.get('/oauth/callback', (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const error = c.req.query('error');
  const errorDescription = c.req.query('error_description');

  if (error) {
    return c.html(`<!DOCTYPE html><html><head><title>Authorization Failed</title><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#fafafa}.card{max-width:480px;padding:2rem;border:1px solid #27272a;border-radius:12px;text-align:center}.code{font-family:monospace;background:#18181b;padding:1rem;border-radius:8px;word-break:break-all;margin:1rem 0;font-size:0.9rem;color:#a3e635}.error{color:#f87171}</style></head><body><div class="card"><h2>Authorization Failed</h2><p class="error">${errorDescription || error}</p><p>Close this window and try again.</p></div></body></html>`);
  }

  if (!code) {
    return c.html(`<!DOCTYPE html><html><head><title>No Authorization Code</title><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#fafafa}.card{max-width:480px;padding:2rem;border:1px solid #27272a;border-radius:12px;text-align:center}</style></head><body><div class="card"><h2>No Authorization Code</h2><p>The authorization server did not return a code. Close this window and try again.</p></div></body></html>`);
  }

  return c.html(`<!DOCTYPE html><html><head><title>Authorization Code</title><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0a0a0a;color:#fafafa}.card{max-width:480px;padding:2rem;border:1px solid #27272a;border-radius:12px;text-align:center}.code{font-family:monospace;background:#18181b;padding:1rem;border-radius:8px;word-break:break-all;margin:1rem 0;font-size:0.9rem;color:#a3e635}.state{font-family:monospace;background:#18181b;padding:0.75rem;border-radius:8px;word-break:break-all;margin:0.5rem 0;font-size:0.75rem;color:#71717a}p{color:#a1a1aa;font-size:0.9rem}</style></head><body><div class="card"><h2>✅ Authorization Complete</h2><p>Copy the authorization code below and paste it back to your agent:</p><div class="code">${code}</div>${state ? `<p>State (also needed):</p><div class="state">${state}</div>` : ''}<p>Close this window after copying.</p></div></body></html>`);
});

// Mount routes (logs first — more specific path before wildcard schemas)
app.route('/api/schemas/logs', logs);
app.route('/api/schemas', schemas);
app.route('/api/schemas', health);
app.route('/api/products', products);
app.route('/api/secrets', secretsRoute);
app.route('/api/config', configRoute);
app.route('/api/media', mediaRoute);
app.route('/api/accounts', accountsRoute);
app.route('/api/auth', authRoute);
app.route('/api/visibility', visibilityRoute);
app.route('/api/plugins', pluginsRoute);
app.route('/api/core-hooks', coreHooksRoute);
app.route('/api/runtime-hooks', runtimeHooksRoute);
app.route('/api/runtime-plugins', runtimeActionsRoute);
app.route('/api/forms', formsRoute);
app.route('/api/mail', mailRoute);
app.route('/api/objects', objectsRoute);
app.route('/api/specs', specsRoute);
app.route('/api/tokens', tokensRoute);
app.route('/api/publish-tokens', publishTokensRoute);
app.route('/api/webhooks', webhooksRoute);
app.route('/api/edge-sync', edgeSyncRoute);
app.route('/api/admin/bindings', adminBindingsRoute);
app.route('/api', deployExecutionsRoute);
app.route('/api', repositorySnapshotsRoute);
app.route('/api', projectsRoute);
app.route('/api/knowledge-base', knowledgeBase);
app.route('/api', subTenantsRoute);
app.route('/api', tenantRolesRoute);
app.route('/api', tenantRegistrationRoute);
app.route('/api', entryGrantsRoute);
app.route('/api', selfWorkspacesRoute);
app.route('/mcp', mcpRoute);

// Plugin API routes (auto-wired from api/plugin-routes.ts)
mountPluginRoutes(app);

// SPA Fallback for routes caught by run_worker_first but not handled by Hono
app.notFound(async (c) => {
  const assets = c.env.ASSETS;
  if (assets) {
    const url = new URL(c.req.url);
    const response = await assets.fetch(new Request(new URL('/index.html', url).toString()));
    if (response.ok) return response;
  }
  return c.json({ error: 'Not found' }, 404);
});

// Error handler
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  if (err instanceof BindingValidationError) {
    return c.json({ error: err.message, code: err.code }, err.status as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 503 | 504);
  }
  console.error('Unhandled error:', err);
  return c.json({ error: 'Internal server error' }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    const { handleFormReminders } = await import('./routes/forms');
    ctx.waitUntil(handleFormReminders(env));

    // ── Edge-sync outbox drain (plan §8.2 W-5/W-6) ──
    // The drain is WRITE-TIME since 202612230001 (pg_net notify trigger →
    // POST /api/edge-sync/flush). This hourly call is the residual safety
    // net: it recovers any row whose webhook flush failed within the hour
    // (instead of waiting for the next write or the daily reconcile), and
    // it IS the drain when system_config edge_sync.webhook_mode = 'cron'
    // (self-hosted installs without pg_net). The queue binding may be
    // absent in unconfigured environments (drain is then a no-op).
    ctx.waitUntil(
      (async () => {
        try {
          const { createSupabaseAdminClient } = await import('./lib/supabase');
          const admin = await createSupabaseAdminClient(env);
          const enqueued = await drainEdgeSyncOutbox(env, admin);
          if (enqueued > 0) console.log(`[cron] edge-sync outbox drained: ${enqueued} message(s) enqueued`);
        } catch (error) {
          console.error('[cron] edge-sync outbox drain failed:', error);
        }
      })(),
    );

    // Durable deploy outbox recovery. Failed sends remain pending for the next sweep.
    ctx.waitUntil(
      (async () => {
        try {
          const published = await drainDeployExecutionOutbox(env);
          if (published > 0) console.log(`[cron] deploy outbox published: ${published} message(s)`);
        } catch (error) {
          console.error('[cron] deploy outbox drain failed:', error instanceof Error ? error.message : String(error));
        }
      })(),
    );

    // Private repository archives expire after 24 hours. R2 deletion precedes
    // metadata deletion so a failed purge remains retryable.
    ctx.waitUntil(
      (async () => {
        try {
          const { purgeExpiredRepositorySnapshots } = await import('./lib/repositorySnapshotExpiry');
          const purged = await purgeExpiredRepositorySnapshots(env);
          if (purged > 0) console.log(`[cron] repository snapshots purged: ${purged}`);
        } catch (error) {
          console.error('[cron] repository snapshot purge failed:', error instanceof Error ? error.message : String(error));
        }
      })(),
    );

    // ── system.scheduled fan-out (hook registry: status wired) ──
    // One dispatch per cron tick to every registered plugin hook,
    // error-isolated — a failing sweep never blocks the others or the drain.
    const scheduledHooks = getRegisteredApiPluginHooks().filter((h) => h.target === SYSTEM_SCHEDULED_HOOK);
    for (const hook of scheduledHooks) {
      const context: ScheduledHookContext = { cron: event.cron, env, ctx };
      ctx.waitUntil(
        Promise.resolve(hook.handler(context)).catch((err: unknown) =>
          console.error(`[cron] system.scheduled hook "${hook.key}" failed:`, err),
        ),
      );
    }
  },
  async queue(batch: { readonly queue: string; readonly messages: readonly { readonly id: string; readonly timestamp: Date; readonly body: unknown; readonly attempts: number; ack?(): void; retry?(): void }[]; ackAll(): void; retryAll(): void }, env: Env, ctx: ExecutionContext): Promise<void> {
    if (batch.queue.endsWith('--core--deploy-executions')) {
      await handleDeployExecutionBatch(batch, env);
      return;
    }
    console.log(`[queue] Received batch on "${batch.queue}" with ${batch.messages.length} message(s)`);
    const hooks = getRegisteredApiPluginHooks().filter((h) => h.target === QUEUE_MESSAGE_HOOK);
    console.log(`[queue] Found ${hooks.length} registered hook(s) for target "${QUEUE_MESSAGE_HOOK}"`);
    for (const message of batch.messages) {
      console.log(`[queue] Dispatching message id=${message.id} attempts=${message.attempts} body=${JSON.stringify(message.body)}`);
      for (const hook of hooks) {
        console.log(`[queue] Invoking hook "${hook.key}" (kind=${hook.kind})`);
        const context: QueueMessageHookContext = { message: message.body, env, ctx };
        ctx.waitUntil(
          Promise.resolve(hook.handler(context))
            .then(() => console.log(`[queue] Hook "${hook.key}" completed for message ${message.id}`))
            .catch((err: unknown) => console.error(`[queue] Hook "${hook.key}" FAILED for message ${message.id}:`, err))
        );
      }
    }
    batch.ackAll();
    console.log(`[queue] Batch on "${batch.queue}" acknowledged`);
  },
};

export { handleFormReminders };
export * from './plugin-workflows.ts';

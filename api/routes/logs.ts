import { Hono } from 'hono';
import { requireAnyJwtRole, requireAuthSession } from '../lib/auth';
import { createSupabaseClient, type Env } from '../lib/supabase';

const logs = new Hono<{ Bindings: Env }>();

interface IpAddressRow {
  ip_address: string | null;
}

// Tenancy model (202612200004_agent_logs_tenancy.sql): every agent_logs row
// carries a tenant_id and RLS scopes reads — super-admin sees all rows,
// active tenant members see their workspace's rows, support sees own rows.
// The list/stats/download endpoints are therefore open to any authenticated
// session and rely on RLS for scoping; no route-level tenant filter is
// needed (and none must be added — the user token's RLS context is the
// source of truth). Destructive endpoints stay support/super-admin only.

// GET /api/schemas/logs — List log entries (paginated, filterable).
// Row visibility is RLS-scoped per workspace; super-admin may narrow the
// result cross-tenant via the optional tenant_id query filter.
logs.get('/', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);

  const page = parseInt(c.req.query('page') || '1', 10);
  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 200);
  const schemaSlug = c.req.query('schema_slug') || null;
  const method = c.req.query('method') || null;
  const minStatus = c.req.query('min_status') ? parseInt(c.req.query('min_status')!, 10) : null;
  const from = c.req.query('from') || null; // ISO date
  const to = c.req.query('to') || null;
  const tenantId = c.req.query('tenant_id') || null;

  let query = supabase
    .from('agent_logs')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range((page - 1) * limit, page * limit - 1);

  if (schemaSlug) query = query.eq('schema_slug', schemaSlug);
  if (method) query = query.eq('method', method.toUpperCase());
  if (minStatus) query = query.gte('status_code', minStatus);
  if (from) query = query.gte('created_at', from);
  if (to) query = query.lte('created_at', to);
  if (tenantId) query = query.eq('tenant_id', tenantId);

  const { data, error, count } = await query;

  if (error) {
    return c.json({ error: 'Failed to fetch logs', detail: error.message }, 500);
  }

  return c.json({
    logs: data ?? [],
    pagination: {
      page,
      limit,
      total: count ?? 0,
      pages: Math.ceil((count ?? 0) / limit),
    },
  });
});

// GET /api/schemas/logs/stats — Aggregate stats for dashboard.
// Counts are RLS-scoped: super-admin gets platform-wide aggregates, tenant
// members get their workspace's numbers.
logs.get('/stats', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);

  // Total logs
  const { count: total } = await supabase
    .from('agent_logs')
    .select('*', { count: 'exact', head: true });

  // Logs in last 24h
  const since24h = new Date(Date.now() - 86400_000).toISOString();
  const { count: last24h } = await supabase
    .from('agent_logs')
    .select('*', { count: 'exact', head: true })
    .gte('created_at', since24h);

  // Errors (status >= 400)
  const { count: errors } = await supabase
    .from('agent_logs')
    .select('*', { count: 'exact', head: true })
    .gte('status_code', 400);

  // Unique IPs
  const { data: ipData } = await supabase
    .from('agent_logs')
    .select('ip_address')
    .not('ip_address', 'is', null);

  const uniqueIps = new Set(
    ((ipData ?? []) as IpAddressRow[])
      .map((row) => row.ip_address)
      .filter((ip): ip is string => Boolean(ip))
  ).size;

  return c.json({
    total: total ?? 0,
    last_24h: last24h ?? 0,
    errors: errors ?? 0,
    unique_agents: uniqueIps,
  });
});

// GET /api/schemas/logs/download — Download logs as JSON file.
// RLS-scoped like the list endpoint; the exported rows are exactly the rows
// the caller may read.
logs.get('/download', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const schemaSlug = c.req.query('schema_slug') || null;
  const from = c.req.query('from') || null;
  const to = c.req.query('to') || null;

  let query = supabase
    .from('agent_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(5000);

  if (schemaSlug) query = query.eq('schema_slug', schemaSlug);
  if (from) query = query.gte('created_at', from);
  if (to) query = query.lte('created_at', to);

  const { data, error } = await query;

  if (error) {
    return c.json({ error: 'Failed to export logs' }, 500);
  }

  const filename = `agent-logs-${new Date().toISOString().split('T')[0]}.json`;

  return new Response(JSON.stringify(data ?? [], null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
});

// DELETE /api/schemas/logs — Clear all logs (or by filter).
// Support/super-admin only. Row-level scoping is enforced by RLS
// (support deletes only own entries, super-admin any filtered set).
logs.delete('/', async (c) => {
  const auth = await requireAnyJwtRole(c, ['support', 'super-admin']);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);
  const schemaSlug = c.req.query('schema_slug') || null;
  const before = c.req.query('before') || null; // ISO date — delete logs older than this

  let query = supabase.from('agent_logs').delete();

  if (schemaSlug) {
    query = query.eq('schema_slug', schemaSlug);
  } else if (before) {
    query = query.lte('created_at', before);
  } else {
    // Delete all — require explicit confirmation via query param
    const confirm = c.req.query('confirm');
    if (confirm !== 'true') {
      return c.json({ error: 'Add ?confirm=true to delete all logs' }, 400);
    }
    query = query.neq('id', '00000000-0000-0000-0000-000000000000'); // match all
  }

  const { error } = await query;

  if (error) {
    return c.json({ error: 'Failed to delete logs', detail: error.message }, 500);
  }

  return c.json({ success: true, message: 'Logs deleted' });
});

// DELETE /api/schemas/logs/:id — Delete a single log entry.
// Support/super-admin only; RLS scopes support to their own entries.
logs.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const auth = await requireAnyJwtRole(c, ['support', 'super-admin']);
  if (auth instanceof Response) return auth;

  const supabase = await createSupabaseClient(c.env, auth.token);

  const deleteQuery = supabase
    .from('agent_logs')
    .delete()
    .eq('id', id);

  const { error } = await deleteQuery;

  if (error) {
    return c.json({ error: 'Failed to delete log entry' }, 500);
  }

  return c.json({ success: true });
});

export default logs;

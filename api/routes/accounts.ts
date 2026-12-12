import { Hono } from 'hono';
import { requireAppRole } from '../lib/auth';
import { createSupabaseAdminClient, type Env } from '../lib/supabase';

const accounts = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RoleRow {
  id: number;
  name: string;
  description: string | null;
  app: string[] | null;
}

interface UserRoleRow {
  user_id: string;
  roles: RoleRow | null;
}

interface ProfileRow {
  user_id: string;
  Username: string | null;
  pfp_url: string | null;
  created_at: string | null;
  allow_independent_workspace: boolean | null;
}

accounts.get('/', async (c) => {
  const auth = await requireAppRole(c, 'admin');
  if (auth instanceof Response) {
    return auth;
  }

  const admin = await createSupabaseAdminClient(c.env);

  const [{ data: profiles, error: profileError }, { data: userRoles, error: rolesError }] = await Promise.all([
    admin
      .from('user_profile')
      .select('user_id, "Username", pfp_url, created_at, allow_independent_workspace')
      .order('created_at', { ascending: false }),
    admin
      .from('user_roles')
      .select('user_id, roles(id, name, description, app)'),
  ]);

  if (profileError) {
    console.error('Error fetching user profiles:', profileError);
    return c.json({ error: 'Failed to load user profiles.' }, 500);
  }

  if (rolesError) {
    console.error('Error fetching user roles:', rolesError);
    return c.json({ error: 'Failed to load user roles.' }, 500);
  }

  const emailByUserId = new Map<string, string>();
  const perPage = 1000;

  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.error('Error fetching auth users:', error);
      return c.json({ error: 'Failed to load account emails.' }, 500);
    }

    const users = data.users ?? [];
    for (const user of users) {
      if (user.id && user.email) {
        emailByUserId.set(user.id, user.email);
      }
    }

    if (users.length < perPage) {
      break;
    }
  }

  const rolesByUser = new Map<string, RoleRow[]>();
  for (const row of (userRoles ?? []) as unknown as UserRoleRow[]) {
    if (!rolesByUser.has(row.user_id)) {
      rolesByUser.set(row.user_id, []);
    }

    if (row.roles) {
      rolesByUser.get(row.user_id)?.push(row.roles);
    }
  }

  const result = ((profiles ?? []) as ProfileRow[]).map((profile) => ({
    user_id: profile.user_id,
    Username: profile.Username,
    pfp_url: profile.pfp_url,
    created_at: profile.created_at,
    email: emailByUserId.get(profile.user_id) ?? null,
    roles: rolesByUser.get(profile.user_id) ?? [],
    allowIndependentWorkspace: profile.allow_independent_workspace !== false,
  }));

  return c.json(result);
});

// PATCH /api/accounts/:userId/independent-workspace — the super-admin
// user-management option gating self-service workspace creation (Chunk 1.6,
// D26). Per-user flag on user_profile; default true.
accounts.patch('/:userId/independent-workspace', async (c) => {
  const auth = await requireAppRole(c, 'super-admin');
  if (auth instanceof Response) {
    return auth;
  }

  const userId = c.req.param('userId');
  if (!UUID_RE.test(userId)) {
    return c.json({ error: 'Invalid user id.' }, 400);
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (typeof body?.allowIndependentWorkspace !== 'boolean') {
    return c.json({ error: 'allowIndependentWorkspace (boolean) ist erforderlich.' }, 400);
  }

  const admin = await createSupabaseAdminClient(c.env);
  const { data, error } = await admin
    .from('user_profile')
    .update({ allow_independent_workspace: body.allowIndependentWorkspace })
    .eq('user_id', userId)
    .select('user_id, allow_independent_workspace')
    .single();

  if (error || !data) {
    console.error('Failed to update allow_independent_workspace:', error);
    return c.json({ error: 'Die Option konnte nicht gespeichert werden.' }, 500);
  }

  return c.json({ user: data });
});

export default accounts;
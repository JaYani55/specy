/**
 * Self-service workspace creation + workspace-state (Chunk 1.6 Phase B,
 * specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md §3.4/§3.5).
 *
 * POST /api/tenants/self — an authenticated user creates an INDEPENDENT
 *   workspace (they become its tenant admin). Gated by the per-user
 *   super-admin option `user_profile.allow_independent_workspace` (D26) and a
 *   numeric per-user cap (`system_config` `core.workspace.self_service_max`,
 *   default 3; the bootstrap personal workspace is excluded from the count).
 *   The membership + built-in tenant-role definitions come from the existing
 *   AFTER INSERT triggers (create_default_tenant_membership /
 *   seed_builtin_tenant_role_definitions) — no duplicated seeding logic.
 *
 * GET /api/workspace-state — onboarding state for the /onboarding screen
 *   (CI-25): whether an active membership exists, whether the stored
 *   active_tenant_id is orphaned (kicked-out scenario), the personal
 *   fallback workspace, and whether self-service creation is allowed.
 */
import { Hono } from 'hono';
import { requireAuthSession } from '../lib/auth';
import { createSupabaseAdminClient, createSupabaseClient, type Env } from '../lib/supabase';
import { getConfigValue, CORE_NAMESPACE } from '../lib/systemConfig';
import { generateSubTenantSlug } from './subTenants';

const selfWorkspaces = new Hono<{ Bindings: Env }>();

const DEFAULT_MAX_WORKSPACES = 3;
const MAX_NAME_LENGTH = 80;

interface ProfileRow {
  active_tenant_id: string | null;
  allow_independent_workspace: boolean | null;
}

interface MembershipRow {
  tenant_id: string;
  is_tenant_admin: boolean | null;
}

interface TenantRow {
  id: string;
  name: string | null;
  slug: string | null;
}

async function loadWorkspaceState(env: Env, userId: string) {
  const admin = await createSupabaseAdminClient(env);

  const [profileResult, membershipResult, personalResult, createdResult, maxResult] = await Promise.all([
    admin
      .from('user_profile')
      .select('active_tenant_id, allow_independent_workspace')
      .eq('user_id', userId)
      .maybeSingle(),
    admin
      .from('tenant_users')
      .select('tenant_id, is_tenant_admin')
      .eq('user_id', userId)
      .eq('status', 'active'),
    admin
      .from('tenants')
      .select('id')
      .eq('default_for_user_id', userId)
      .maybeSingle(),
    admin
      .from('tenants')
      .select('id, name, slug')
      .eq('created_by', userId)
      .is('default_for_user_id', null),
    getConfigValue(env, CORE_NAMESPACE, 'workspace.self_service_max'),
  ]);

  const profile = (profileResult.data ?? null) as ProfileRow | null;
  const memberships = (membershipResult.data ?? []) as MembershipRow[];
  const createdWorkspaces = (createdResult.data ?? []) as TenantRow[];

  const activeTenantIds = new Set(memberships.map((m) => m.tenant_id));
  const hasActiveMembership = activeTenantIds.size > 0;
  const orphanedActiveTenant = Boolean(
    profile?.active_tenant_id && !activeTenantIds.has(profile.active_tenant_id),
  );

  const adminCreatedIds = new Set(
    createdWorkspaces
      .filter((tenant) => memberships.some((m) => m.tenant_id === tenant.id && m.is_tenant_admin))
      .map((tenant) => tenant.id),
  );
  const maxWorkspaces = Number.parseInt(maxResult, 10) || DEFAULT_MAX_WORKSPACES;

  return {
    hasActiveMembership,
    orphanedActiveTenant,
    personalWorkspaceId: (personalResult.data as { id: string } | null)?.id ?? null,
    allowIndependentWorkspace: profile?.allow_independent_workspace !== false,
    createdWorkspaces: adminCreatedIds.size,
    maxWorkspaces,
    canCreate: profile?.allow_independent_workspace !== false && adminCreatedIds.size < maxWorkspaces,
  };
}

// GET /api/workspace-state
selfWorkspaces.get('/workspace-state', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.userId) return c.json({ error: 'Authentication required.' }, 401);

  try {
    const state = await loadWorkspaceState(c.env, auth.userId);
    return c.json(state);
  } catch (error) {
    console.error('workspace-state failed:', error);
    return c.json({ error: 'Arbeitsbereich-Status konnte nicht geladen werden.' }, 500);
  }
});

// POST /api/tenants/self
selfWorkspaces.post('/tenants/self', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  if (!auth.userId) return c.json({ error: 'Authentication required.' }, 401);

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) {
    return c.json({ error: 'Ein Name mit maximal 80 Zeichen ist erforderlich.' }, 400);
  }

  try {
    const admin = await createSupabaseAdminClient(c.env);

    // Per-user gate (D26): the super-admin option in user management.
    const { data: profile } = await admin
      .from('user_profile')
      .select('allow_independent_workspace')
      .eq('user_id', auth.userId)
      .maybeSingle();
    if ((profile as ProfileRow | null)?.allow_independent_workspace === false) {
      return c.json({ error: 'Das Erstellen eigener Arbeitsbereiche ist für dein Konto deaktiviert.' }, 403);
    }

    // Per-user cap (D26): independently created workspaces with an active
    // admin membership; the bootstrap personal workspace does not count.
    const state = await loadWorkspaceState(c.env, auth.userId);
    if (!state.canCreate) {
      return c.json({ error: 'Das Limit eigener Arbeitsbereiche ist erreicht.' }, 403);
    }

    // Unique slug derived from the requested name (same transliteration rules).
    let slug = generateSubTenantSlug(name);
    let suffix = 2;
    while (true) {
      const { data: existing } = await admin
        .from('tenants')
        .select('id')
        .eq('slug', slug)
        .limit(1);
      if (!existing?.length) break;
      slug = `${generateSubTenantSlug(name)}-${suffix}`;
      suffix += 1;
    }

    // The AFTER INSERT triggers create the active tenant-admin membership for
    // created_by (create_default_tenant_membership) and seed the built-in
    // tenant-role definitions (seed_builtin_tenant_role_definitions).
    const { data: tenant, error: insertError } = await admin
      .from('tenants')
      .insert({ slug, name, created_by: auth.userId })
      .select('id, name, slug')
      .single();
    if (insertError || !tenant) {
      console.error('self workspace insert failed:', insertError);
      return c.json({ error: 'Der Arbeitsbereich konnte nicht erstellt werden.' }, 500);
    }

    // Active-tenant switch via the USER client: switch_active_tenant() is
    // SECURITY DEFINER and resolves the caller through current_user_id() —
    // an admin-client call would carry no `sub` and fail. The console must
    // force refreshSession() afterwards (claims change at next mint).
    const userClient = await createSupabaseClient(c.env, auth.token);
    const { error: switchError } = await userClient.rpc('switch_active_tenant', {
      p_tenant_id: (tenant as TenantRow).id,
    });
    if (switchError) {
      console.error('switch_active_tenant failed after self workspace creation:', switchError);
      return c.json({ error: 'Der Arbeitsbereich wurde erstellt, konnte aber nicht aktiviert werden.' }, 500);
    }

    return c.json({ tenant }, 201);
  } catch (error) {
    console.error('self workspace creation failed:', error);
    return c.json({ error: 'Der Arbeitsbereich konnte nicht erstellt werden.' }, 500);
  }
});

export default selfWorkspaces;

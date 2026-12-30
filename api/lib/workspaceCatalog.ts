import type { VerifiedAuthSession } from './auth.ts';
import { BindingValidationError, safeErrorMessage } from './bindingValidation.ts';
import { createSupabaseClient, type Env } from './supabase.ts';

export interface AuthorizedWorkspaceDto {
  id: string;
  name: string;
  tenant_name: string;
  organization_name: null;
  slug: string;
  organization_slug: string | null;
  is_tenant_admin: boolean;
  is_default: boolean;
  /** True only for the tenant in the freshly verified token. */
  active: boolean;
}

interface MembershipRow {
  tenant_id: string;
  is_tenant_admin: boolean | null;
}

interface TenantRow {
  id: string;
  name: string | null;
  slug: string | null;
  organization_slug: string | null;
  default_for_user_id: string | null;
}

/**
 * Lists root workspaces through the caller-scoped client. RLS and active
 * membership remain authoritative; global platform roles grant no access.
 */
export async function listAuthorizedWorkspaces(
  env: Env,
  auth: VerifiedAuthSession,
): Promise<AuthorizedWorkspaceDto[]> {
  if (!auth.userId) throw new BindingValidationError('Authentication required.', 401, 'authentication_required');
  const client = await createSupabaseClient(env, auth.token);
  const { data: membershipData, error: membershipError } = await client
    .from('tenant_users')
    .select('tenant_id, is_tenant_admin, sub_tenant_id')
    .eq('user_id', auth.userId)
    .eq('status', 'active')
    .is('sub_tenant_id', null);
  if (membershipError) {
    throw new BindingValidationError(safeErrorMessage(membershipError, 'Arbeitsbereiche konnten nicht geladen werden.'), 500, 'workspace_list_failed');
  }

  const memberships = (membershipData ?? []) as MembershipRow[];
  const tenantIds = memberships.map((membership) => membership.tenant_id);
  if (tenantIds.length === 0) return [];

  const { data: tenantData, error: tenantError } = await client
    .from('tenants')
    .select('id, name, slug, organization_slug, default_for_user_id')
    .in('id', tenantIds)
    .order('name', { ascending: true });
  if (tenantError) {
    throw new BindingValidationError(safeErrorMessage(tenantError, 'Arbeitsbereiche konnten nicht geladen werden.'), 500, 'workspace_list_failed');
  }

  const tenants = new Map((tenantData ?? []).map((row) => [String(row.id), row as TenantRow]));
  return memberships.flatMap((membership): AuthorizedWorkspaceDto[] => {
    const tenant = tenants.get(membership.tenant_id);
    if (!tenant) return [];
    const name = tenant.name ?? tenant.slug ?? membership.tenant_id;
    return [{
      id: tenant.id,
      name,
      tenant_name: name,
      organization_name: null,
      slug: tenant.slug ?? tenant.id,
      organization_slug: tenant.organization_slug,
      is_tenant_admin: membership.is_tenant_admin === true,
      is_default: tenant.default_for_user_id === auth.userId,
      active: auth.tenantId === tenant.id,
    }];
  }).sort((left, right) =>
    Number(right.active) - Number(left.active)
    || Number(right.is_default) - Number(left.is_default)
    || left.name.localeCompare(right.name));
}

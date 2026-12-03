/**
 * Pure helpers for frontend publish tokens (RBAC Rework Phase C item 9).
 * Kept import-free so tests can load them directly under Node ESM.
 */

/** Publish tokens use the `fpt_` prefix to stay distinct from PATs (`spc_…`). */
export function parsePublishToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = authorizationHeader.match(/^Bearer\s+(fpt_.+)$/i);
  return match?.[1] ?? null;
}

export type PublishSurface = 'pages' | 'objects' | 'forms';

export interface PublishGateResource {
  tenantId: string;
  surface: PublishSurface;
  resourceId?: string;
  apiTokenRequired?: boolean | null;
}

export interface PublishTokenClaims {
  id: string;
  tenant_id: string;
  surfaces: string[];
  resource_ids: string[] | null;
}

/**
 * Pure scope/validity check for a resolved publish-token row against the
 * requested resource. Shared by the Worker-side validation path.
 */
export function publishTokenGrants(
  row: {
    tenant_id: string;
    surfaces: string[];
    resource_ids: string[] | null;
    revoked_at?: string | null;
    expires_at?: string | null;
  },
  resource: PublishGateResource,
  now: Date = new Date(),
): boolean {
  if (row.revoked_at) return false;
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) return false;
  if (row.tenant_id !== resource.tenantId) return false;
  if (!Array.isArray(row.surfaces) || !row.surfaces.includes(resource.surface)) return false;
  if (Array.isArray(row.resource_ids) && row.resource_ids.length > 0) {
    if (!resource.resourceId || !row.resource_ids.includes(resource.resourceId)) return false;
  }
  return true;
}

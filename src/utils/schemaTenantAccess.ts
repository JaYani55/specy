/**
 * Tenant-match rules for pages under page schemas.
 *
 * Tenant-bound schemas (tenant_id set) require an exact tenant match between
 * the page and its schema. Global default schemas (tenant_id null — the seeded
 * 'blog' / 'service-product' rows) are shared resources: pages under them are
 * stamped with their creator's active workspace (DB default current_tenant_id,
 * mirrored by the API insert path), so the page's tenant may legitimately
 * differ from the schema's null tenant.
 */

export const pageMatchesSchemaTenant = (
  schemaTenantId: string | null | undefined,
  pageTenantId: string | null | undefined,
): boolean => {
  if (schemaTenantId === null || schemaTenantId === undefined) return true;
  return (pageTenantId ?? null) === schemaTenantId;
};

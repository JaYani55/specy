import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  capabilitiesFromRpc,
} from '../api/lib/projectTypes.ts';
import {
  normalizeControlCenterCapabilities,
  normalizeProjectAccessMode,
  PROJECT_CONTROL_CENTER_CAPABILITY_TAGS,
} from '../api/lib/projectControlCenter.ts';
import {
  assertContentVersion,
  ContentVersionConflict,
  parseExpectedVersion,
} from '../api/lib/contentVersion.ts';

const read = (path) => readFileSync(path, 'utf8');

test('project-scoped capability mapping is additive and ignores unknown access modes', () => {
  assert.deepEqual(capabilitiesFromRpc({
    'projects.read': true,
    'projects.write': false,
    'projects.resources.read': true,
    'projects.resources.manage': false,
    'projects.deploy': true,
    'projects.admin': false,
  }), {
    read: true,
    write: false,
    resourcesRead: true,
    resourcesManage: false,
    deploy: true,
    admin: false,
  });

  assert.deepEqual(capabilitiesFromRpc({
    'projects.read': true,
    'projects.write': true,
    'projects.content.manage': true,
    'projects.resources.read': true,
    'projects.resources.manage': true,
    'projects.deploy': false,
    'projects.admin': false,
    'projects.access_mode': 'restricted',
  }), {
    read: true,
    write: true,
    contentManage: true,
    resourcesRead: true,
    resourcesManage: true,
    deploy: false,
    admin: false,
    accessMode: 'restricted',
  });
  assert.equal(capabilitiesFromRpc({ 'projects.access_mode': 'unexpected' }).accessMode, undefined);
});

test('Control Center access modes and capability tags fail closed', () => {
  assert.equal(normalizeProjectAccessMode('workspace'), 'workspace');
  assert.equal(normalizeProjectAccessMode('restricted'), 'restricted');
  assert.throws(() => normalizeProjectAccessMode('private'), (error) => error.code === 'invalid_project_access_mode');
  assert.deepEqual(
    normalizeControlCenterCapabilities(['projects.read', 'projects.deploy', 'projects.read']),
    ['projects.read', 'projects.deploy'],
  );
  assert.deepEqual(PROJECT_CONTROL_CENTER_CAPABILITY_TAGS, [
    'projects.read',
    'projects.content.manage',
    'projects.resources.manage',
    'projects.deploy',
  ]);
  assert.throws(() => normalizeControlCenterCapabilities([]), (error) => error.code === 'invalid_project_capabilities');
  assert.throws(() => normalizeControlCenterCapabilities(['projects.admin']), (error) => error.code === 'invalid_project_capability');
});

test('integer content versions accept matches and report stale current versions', () => {
  assert.equal(parseExpectedVersion(undefined), undefined);
  assert.equal(parseExpectedVersion(3), 3);
  assert.throws(() => parseExpectedVersion('3'), (error) => error.code === 'invalid_expected_version');
  assert.throws(() => parseExpectedVersion(0), (error) => error.code === 'invalid_expected_version');
  assert.throws(() => parseExpectedVersion(1.5), (error) => error.code === 'invalid_expected_version');
  assert.doesNotThrow(() => assertContentVersion(3, 3));
  assert.doesNotThrow(() => assertContentVersion(3, undefined));
  assert.throws(
    () => assertContentVersion(4, 3),
    (error) => error instanceof ContentVersionConflict && error.currentVersion === 4 && error.status === 409,
  );
});

test('Control Center migration is additive, restricted-by-default-only-on-opt-in, and Core-owned', () => {
  const sql = read('migrations/202612300001_project_control_center.sql');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'workspace'/);
  assert.match(sql, /CHECK \(access_mode IN \('workspace', 'restricted'\)\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.project_access_grants/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.has_project_permission/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.list_accessible_project_ids/);
  assert.match(sql, /v_project_tenant_id IS DISTINCT FROM p_tenant_id/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS content_version bigint NOT NULL DEFAULT 1/);
  assert.match(sql, /NEW\.content_version := OLD\.content_version \+ 1/);
  assert.match(sql, /projects\.content\.manage/);
  assert.match(sql, /projects\.resources\.manage/);
  assert.match(sql, /projects\.deploy/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.equal(sql.includes('pluradash.'), false, 'Core migration must not reference plugin tables');

  const order = read('scripts/lib/migration-order.mjs');
  assert.ok(
    order.indexOf('202612300001_project_control_center.sql') < order.indexOf('202610120001_repair_catalogue_product_aggregate_rpcs.sql'),
    'Control Center migration must stay above the catalogue repair tail',
  );
});

test('project routes enforce accessible IDs and restricted-project 404 wiring', () => {
  // Wiring contract: restricted projects are filtered at listing and hidden at detail,
  // while every project-scoped authorization call includes the project ID.
  const service = read('api/lib/projectService.ts');
  assert.match(service, /listAccessibleProjectIds\(env, auth, tenantId\)/);
  assert.match(service, /\.in\('id', accessibleIds\)/);
  const authz = read('api/lib/projectAuthz.ts');
  assert.match(authz, /rpc\('list_accessible_project_ids'/);
  assert.match(authz, /p_project_id: projectId/);
  assert.match(authz, /accessMode === 'restricted' && !capabilities\.read/);
  assert.match(authz, /404, 'project_not_found'/);
  assert.match(authz, /authorizeContentRow/);
  assert.match(authz, /authorizeSchemaSlug/);

  const routes = read('api/routes/projects.ts');
  assert.ok(routes.indexOf("projects.get('/projects/:projectId/control-center'") < routes.indexOf("projects.get('/projects/:projectId'"));
  assert.match(routes, /projects\.patch\('\/projects\/:projectId\/access-mode'/);
  assert.match(routes, /projects\.put\('\/projects\/:projectId\/access-grants'/);
  assert.match(routes, /projects\.delete\('\/projects\/:projectId\/access-grants\/:grantId'/);
});

test('workspace catalog and PAT workspace switch have explicit membership wiring', () => {
  // Wiring contract: workspace lists are caller-scoped and PAT workspace switches
  // verify the minted tenant instead of trusting a requested UUID.
  const catalog = read('api/lib/workspaceCatalog.ts');
  assert.match(catalog, /createSupabaseClient\(env, auth\.token\)/);
  assert.match(catalog, /\.eq\('status', 'active'\)/);
  assert.match(catalog, /\.is\('sub_tenant_id', null\)/);
  assert.match(catalog, /active: auth\.tenantId === tenant\.id/);
  const workspaceRoutes = read('api/routes/selfWorkspaces.ts');
  assert.match(workspaceRoutes, /selfWorkspaces\.get\('\/workspaces'/);
  assert.match(workspaceRoutes, /listAuthorizedWorkspaces/);

  const tokenRoutes = read('api/routes/tokens.ts');
  assert.match(tokenRoutes, /body\?\.workspaceId/);
  assert.match(tokenRoutes, /exchangeApiTokenForSession\(c\.env, rawToken, workspaceId \? \{ workspaceId \} : \{\}\)/);
  assert.match(tokenRoutes, /auth\.tenantId !== workspaceId/);
  assert.match(tokenRoutes, /expires_in:/);
  const exchange = read('api/lib/apiTokens.ts');
  assert.match(exchange, /const cacheKey = `\$\{tokenHash\}:\$\{options\.workspaceId \?\? 'default'\}`/);
  assert.match(exchange, /requested workspace exceeds the PAT pin/);
  assert.match(exchange, /sub-tenant PAT pin cannot be switched to a root workspace/);
});

test('schema and Object mutations have project-access and integer-version wiring', () => {
  // Wiring contract: repository schema export excludes secret values and creation
  // assigns explicitly; ordinary content updates check project and integer version.
  const repository = read('api/lib/repositorySchemas.ts');
  assert.match(repository, /getRepositorySchemaExport/);
  assert.match(repository, /createRepositorySchema/);
  assert.match(repository, /authorizeCoreProject\(env, auth, projectId, 'contentManage'\)/);
  assert.match(repository, /table: 'page_schemas'/);
  assert.doesNotMatch(repository, /registration_code:\s*result\.schema\.registration_code/);
  assert.doesNotMatch(repository, /revalidation_secret:\s*schema\.revalidation_secret/);

  const schemaRoutes = read('api/routes/schemas.ts');
  assert.match(schemaRoutes, /schemas\.post\('\/', async \(c\) =>/);
  assert.match(schemaRoutes, /schemas\.get\('\/:slug\/repository-export'/);
  assert.match(schemaRoutes, /authorizeSchemaSlug/);
  assert.match(schemaRoutes, /authorizeContentRow/);
  assert.match(schemaRoutes, /updateQuery = updateQuery\.eq\('content_version', expectedVersion\)/);

  const objectRoutes = read('api/routes/objects.ts');
  assert.match(objectRoutes, /authorizeContentById/);
  assert.match(objectRoutes, /authorizeContentRow/);
  assert.match(objectRoutes, /updateQuery = updateQuery\.eq\('version', expectedVersion\)/);
  assert.match(objectRoutes, /current_version: error\.currentVersion/);
});

test('attached specs use schema and workspace authorization', () => {
  // Wiring contract: schema bundles/attachments check the parent schema while
  // workspace-level spec writes check both source and target tenants.
  const routes = read('api/routes/specs.ts');
  assert.match(routes, /authorizeSchemaSlug/);
  assert.match(routes, /authorizeContentById\(c\.env, auth, 'page_schemas'/);
  assert.match(routes, /authorizeProjectActor/);
  assert.match(routes, /sourceTenantId !== auth\.tenantId/);
  assert.match(routes, /targetTenantId !== auth\.tenantId/);
});

test('product aggregates enforce canonical-page and schema project access', () => {
  // Wiring contract: product list/read/mutations cannot bypass restricted projects
  // through the aggregate API; schema reassignment checks both schemas.
  const routes = read('api/routes/products.ts');
  assert.match(routes, /authorizeProductById/);
  assert.match(routes, /listAccessibleProjectIds/);
  assert.match(routes, /authorizeContentById\(c\.env, auth, 'page_schemas', input\.schema_id, 'contentManage'\)/);
  assert.match(routes, /authorizeContentById\(c\.env, auth, 'page_schemas', parsed\.value\.schema_id, 'contentManage'\)/);
  const service = read('api/lib/productAggregateService.ts');
  assert.match(service, /content, project_id, updated_at/);
});

test('PluraDash Edge-DB routes use the same project authorization spine', () => {
  // Wiring contract: project ID is optional only for the legacy workspace DB;
  // dedicated Edge-DB routes evaluate Core project capabilities before access.
  const source = read('plugins/pluradash/api/edgeDb.ts');
  assert.match(source, /authorizeCoreProject, authorizeProjectActor/);
  assert.match(source, /projectId, 'read', true/);
  assert.match(source, /body\.projectId, 'resourcesManage', true/);
  assert.match(source, /project\.id, 'resourcesManage', true/);
  assert.match(source, /fresh\.project_id, 'admin', true/);
});

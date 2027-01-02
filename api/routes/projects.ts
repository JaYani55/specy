import { Hono, type Context } from 'hono';
import { requireAuthSession, type VerifiedAuthSession } from '../lib/auth.ts';
import { createSupabaseAdminClient, type Env } from '../lib/supabase.ts';
import {
  assertProjectKey,
  assertSafeText,
  BindingValidationError,
} from '../lib/bindingValidation.ts';
import {
  createProjectBinding,
  detachProjectBinding,
  reconcileProjectDeployTarget,
  verifyProjectBinding,
  type BindingServiceContext,
} from '../lib/bindingService.ts';
import { compileProjectBindingsForTargetKey } from '../lib/bindingCompiler.ts';
import { compileManagedDeployment } from '../lib/deployCompilation.ts';
import type { FlowDefinition } from '../../packages/flows/index.ts';
import { authorizeCoreProject, authorizeProjectActor } from '../lib/projectAuthz.ts';
import { isUuid } from '../lib/projectIdentity.ts';
import {
  assignContentScope,
  createProject,
  getProjectDetail,
  getProjectResources,
  listProjects,
  mapLegacyProject,
  toSafeBindingDto,
  toSafeDeployTargetDto,
  updateProject,
} from '../lib/projectService.ts';
import { archiveProject, deleteProject, restoreProject } from '../lib/projectLifecycle.ts';
import type { ProjectRow, ProjectInventoryType } from '../lib/projectTypes.ts';
import { assignProjectContentBatch, listProjectContentInventory } from '../lib/projectContent.ts';
import {
  getProjectControlCenter,
  listProjectAccessGrants,
  revokeProjectAccessGrant,
  setProjectAccessMode,
  upsertProjectAccessGrant,
} from '../lib/projectControlCenter.ts';

const projects = new Hono<{ Bindings: Env }>();
type ProjectContext = Context<{ Bindings: Env }>;

function context(env: Env, auth: VerifiedAuthSession): BindingServiceContext {
  return { env, actor: { kind: 'user', auth } };
}

async function body(c: ProjectContext): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json() as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object expected');
    return value as Record<string, unknown>;
  } catch {
    throw new BindingValidationError('Ein gültiges JSON-Objekt ist erforderlich.', 400, 'invalid_json');
  }
}

async function respond(c: ProjectContext, work: () => Promise<unknown>, status: 200 | 201 = 200): Promise<Response> {
  try {
    return c.json(await work(), status);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502 | 503 | 504);
    }
    throw error;
  }
}

async function bindingInProject(env: Env, project: ProjectRow, bindingId: string): Promise<void> {
  if (!isUuid(bindingId)) throw new BindingValidationError('Ungültige Binding-ID.', 400, 'invalid_binding_id');
  const admin = await createSupabaseAdminClient(env);
  const { data, error } = await admin.from('project_bindings').select('id')
    .eq('id', bindingId).eq('tenant_id', project.tenant_id).eq('project_id', project.id).maybeSingle();
  if (error || !data) throw new BindingValidationError('Binding wurde in diesem Projekt nicht gefunden.', 404, 'binding_not_found');
}

projects.get('/tenants/:tenantId/projects', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => listProjects(c.env, auth, c.req.param('tenantId'), {
    status: c.req.query('status') as 'active' | 'archived' | undefined,
    search: c.req.query('search'),
    limit: Number(c.req.query('limit') ?? 50),
    offset: Number(c.req.query('offset') ?? 0),
  }));
});

projects.post('/tenants/:tenantId/projects', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return createProject(c.env, auth, c.req.param('tenantId'), {
      slug: typeof input.slug === 'string' ? input.slug : undefined,
      name: String(input.name ?? ''),
    });
  }, 201);
});

projects.post('/tenants/:tenantId/projects/map-legacy', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return mapLegacyProject(
      c.env,
      auth,
      c.req.param('tenantId'),
      assertProjectKey(input.legacyKey),
      typeof input.displayName === 'string' ? input.displayName : undefined,
    );
  }, 201);
});

projects.get('/projects', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => {
    if (!auth.tenantId) {
      throw new BindingValidationError('Ein aktiver Workspace ist für die Projektliste erforderlich.', 403, 'console_scope_required');
    }
    return listProjects(c.env, auth, auth.tenantId, {
      status: c.req.query('status') as 'active' | 'archived' | undefined,
      search: c.req.query('search'),
      limit: Number(c.req.query('limit') ?? 50),
      offset: Number(c.req.query('offset') ?? 0),
    });
  });
});

projects.get('/projects/:projectId/control-center', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => getProjectControlCenter(c.env, auth, c.req.param('projectId')));
});

projects.patch('/projects/:projectId/access-mode', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    await setProjectAccessMode(c.env, auth, c.req.param('projectId'), input.accessMode);
    return getProjectControlCenter(c.env, auth, c.req.param('projectId'));
  });
});

projects.get('/projects/:projectId/access-grants', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => ({
    grants: await listProjectAccessGrants(c.env, auth, c.req.param('projectId')),
  }));
});

projects.put('/projects/:projectId/access-grants', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return upsertProjectAccessGrant(c.env, auth, c.req.param('projectId'), {
      granteeUserId: input.granteeUserId,
      granteeRoleId: input.granteeRoleId,
      capabilities: input.capabilities,
    });
  });
});

projects.delete('/projects/:projectId/access-grants/:grantId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    await revokeProjectAccessGrant(c.env, auth, c.req.param('projectId'), c.req.param('grantId'));
    return { revoked: true };
  });
});

projects.get('/projects/:projectId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => getProjectDetail(c.env, auth, c.req.param('projectId')));
});

projects.patch('/projects/:projectId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return updateProject(c.env, auth, c.req.param('projectId'), {
      slug: String(input.slug ?? ''),
      name: String(input.name ?? ''),
      expectedUpdatedAt: assertSafeText(input.expectedUpdatedAt, 'expectedUpdatedAt', 40),
    });
  });
});

projects.get('/projects/:projectId/content-inventory', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => listProjectContentInventory(c.env, auth, c.req.param('projectId'), {
    type: (c.req.query('type') ?? 'pages') as ProjectInventoryType,
    assignment: (c.req.query('assignment') ?? 'available') as 'available' | 'assigned',
    search: c.req.query('search'),
    limit: Number(c.req.query('limit') ?? 50),
    offset: Number(c.req.query('offset') ?? 0),
  }));
});

projects.post('/projects/:projectId/content-assignments', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return assignProjectContentBatch(c.env, auth, c.req.param('projectId'), {
      items: Array.isArray(input.items) ? input.items as Array<{ type: ProjectInventoryType; id: string; expectedUpdatedAt: string; includeDependencies?: boolean }> : [],
      targetProjectId: input.targetProjectId === undefined ? undefined : input.targetProjectId === null ? null : String(input.targetProjectId),
      reason: String(input.reason ?? ''),
    });
  });
});

projects.put('/projects/:projectId/content-scope', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    const entryId = String(input.entryId ?? '');
    if (!isUuid(entryId)) throw new BindingValidationError('Ungültige Content-ID.', 400, 'invalid_content_id');
    const targetProjectId = input.projectId === null ? null : String(input.projectId ?? '');
    if (targetProjectId !== null && !isUuid(targetProjectId)) {
      throw new BindingValidationError('Ungültige Zielprojekt-ID.', 400, 'invalid_project_id');
    }
    await assignContentScope(c.env, auth, c.req.param('projectId'), {
      table: String(input.table ?? '') as 'pages' | 'forms' | 'page_schemas' | 'objects',
      entryId,
      projectId: targetProjectId,
    });
    return { updated: true };
  });
});

projects.get('/projects/:projectId/bindings', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesRead');
    return (await getProjectResources(c.env, project)).bindings;
  });
});

projects.post('/projects/:projectId/bindings', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesManage', true);
    const input = await body(c);
    const row = await createProjectBinding(context(c.env, auth), {
      tenantId: project.tenant_id,
      projectId: project.id,
      projectKey: project.legacy_key ?? project.id,
      handle: String(input.handle ?? ''),
      kind: String(input.kind ?? '') as 'sql' | 'kv' | 'blob' | 'secret' | 'http_service' | 'domain',
      providerKey: String(input.providerKey ?? ''),
      providerResourceId: input.providerResourceId === undefined ? null : String(input.providerResourceId),
      config: (input.config ?? {}) as Record<string, unknown>,
      secretRef: input.secretRef === undefined ? null : String(input.secretRef),
      reason: typeof input.reason === 'string' ? input.reason : undefined,
    });
    return toSafeBindingDto(row, project.id);
  }, 201);
});

projects.post('/projects/:projectId/bindings/:bindingId/verify', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesManage', true);
    const bindingId = c.req.param('bindingId');
    await bindingInProject(c.env, project, bindingId);
    return toSafeBindingDto(await verifyProjectBinding(context(c.env, auth), bindingId), project.id);
  });
});

projects.post('/projects/:projectId/bindings/:bindingId/detach', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesManage', true);
    const bindingId = c.req.param('bindingId');
    await bindingInProject(c.env, project, bindingId);
    const input = await body(c);
    return toSafeBindingDto(await detachProjectBinding(
      context(c.env, auth),
      bindingId,
      assertSafeText(input.reason, 'reason'),
    ), project.id);
  });
});

projects.get('/projects/:projectId/deploy-targets', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesRead');
    return (await getProjectResources(c.env, project)).deployTargets;
  });
});

projects.post('/projects/:projectId/deploy-targets', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'resourcesManage', true);
    const input = await body(c);
    const row = await reconcileProjectDeployTarget(context(c.env, auth), {
      tenantId: project.tenant_id,
      projectId: project.id,
      projectKey: project.legacy_key ?? project.id,
      deployTargetKey: String(input.deployTargetKey ?? ''),
      targetConfig: (input.targetConfig ?? {}) as Record<string, unknown>,
      isDefault: input.isDefault === true,
      status: (input.status ?? 'pending') as 'pending' | 'ready' | 'error' | 'disabled',
      reason: typeof input.reason === 'string' ? input.reason : undefined,
    });
    return toSafeDeployTargetDto(row, project.id);
  }, 201);
});

projects.post('/projects/:projectId/deploy', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const { project, capabilities } = await authorizeCoreProject(c.env, auth, c.req.param('projectId'), 'deploy', true);
    const input = await body(c);
    const requestedKey = assertSafeText(String(input.deployTargetKey ?? input.publicTargetKey ?? input.targetKey ?? ''), 'deployTargetKey', 128);
    if (input.schemaKeys !== undefined && (!Array.isArray(input.schemaKeys) || input.schemaKeys.some((key: unknown) => typeof key !== 'string'))) {
      throw new BindingValidationError('schemaKeys muss ein String-Array sein.', 422, 'invalid_schema_reference');
    }
    // Validate flows input shape (detailed validation happens in compileFlows)
    if (input.flows !== undefined) {
      if (!Array.isArray(input.flows)) {
        throw new BindingValidationError('flows muss ein Array sein.', 422, 'invalid_flows');
      }
      for (const flow of input.flows) {
        if (!flow || typeof flow !== 'object' || Array.isArray(flow)) {
          throw new BindingValidationError('Jeder Flow muss ein Objekt sein.', 422, 'invalid_flow_shape');
        }
        if (typeof (flow as Record<string, unknown>).id !== 'string') {
          throw new BindingValidationError('Jeder Flow benötigt eine id (String).', 422, 'invalid_flow_shape');
        }
      }
    }
    const managed = await compileManagedDeployment(c.env, auth, project, capabilities, {
      requestedKey,
      manifest: input.manifest,
      idempotencyKey: typeof input.idempotencyKey === 'string' ? input.idempotencyKey : undefined,
      requestOrigin: new URL(c.req.url).origin,
      schemaKeys: input.schemaKeys as string[] | undefined,
      flows: input.flows as FlowDefinition[] | undefined,
    });
    if (managed) return managed;
    const compiled = await compileProjectBindingsForTargetKey(
      context(c.env, auth),
      project.tenant_id,
      project.id,
      requestedKey,
      input.manifest,
    );
    return {
      receipt: compiled.receipt,
      generatedFiles: Object.keys(compiled.generatedFiles).sort(),
      compilerOwnedPaths: compiled.compilerOwnedPaths,
    };
  }, 201);
});

projects.post('/projects/:projectId/archive', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => archiveProject(c.env, auth, c.req.param('projectId')));
});

projects.post('/projects/:projectId/restore', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => restoreProject(c.env, auth, c.req.param('projectId')));
});

projects.post('/projects/:projectId/delete', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, async () => {
    const input = await body(c);
    return deleteProject(c.env, auth, c.req.param('projectId'), {
      contentDisposition: String(input.contentDisposition ?? '') as 'reassign' | 'share' | 'delete',
      targetProjectId: input.targetProjectId === undefined || input.targetProjectId === null ? null : String(input.targetProjectId),
      resourceDispositions: (input.resourceDispositions ?? {}) as Record<string, 'detach' | 'external_delete'>,
      providerResourceDispositions: (input.providerResourceDispositions ?? {}) as Record<string, 'retain' | 'external_delete'>,
      reason: String(input.reason ?? ''),
    });
  });
});

export default projects;

import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireAuthSession } from '../lib/auth.ts';
import { BindingValidationError } from '../lib/bindingValidation.ts';
import type { Env } from '../lib/supabase.ts';
import {
  createRepositorySnapshot,
  getRepositorySnapshot,
  getRepositorySnapshotContent,
} from '../lib/repositorySnapshots.ts';

const repositorySnapshots = new Hono<{ Bindings: Env }>();

async function respond(c: { json: (body: unknown, status?: number) => Response }, work: () => Promise<unknown>, status = 200): Promise<Response> {
  try {
    return c.json(await work(), status as ContentfulStatusCode);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
}

repositorySnapshots.post('/projects/:projectId/repository-snapshots', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Ein gültiges JSON-Objekt ist erforderlich.', code: 'invalid_json' }, 400);
  }
  try {
    const result = await createRepositorySnapshot(c.env, auth, c.req.param('projectId'), body);
    return c.json(result.metadata, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
});

repositorySnapshots.get('/projects/:projectId/repository-snapshots/:snapshotId/content', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  try {
    const result = await getRepositorySnapshotContent(c.env, auth, c.req.param('projectId'), c.req.param('snapshotId'));
    return c.body(result.body, 200, {
      'content-type': 'application/zip',
      'content-length': String(result.body.byteLength),
      'content-disposition': `attachment; filename="${result.metadata.snapshotId}.zip"`,
      'cache-control': 'private, no-store',
      etag: `"${result.metadata.contentHash}"`,
    });
  } catch (error) {
    if (error instanceof BindingValidationError) {
      return c.json({ error: error.message, code: error.code }, error.status as ContentfulStatusCode);
    }
    throw error;
  }
});

repositorySnapshots.get('/projects/:projectId/repository-snapshots/:snapshotId', async (c) => {
  const auth = await requireAuthSession(c);
  if (auth instanceof Response) return auth;
  return respond(c, () => getRepositorySnapshot(c.env, auth, c.req.param('projectId'), c.req.param('snapshotId')));
});

export default repositorySnapshots;

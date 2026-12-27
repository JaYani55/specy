import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FolderKanban, Plus, Search } from 'lucide-react';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { LoadingState } from '@/components/ui/LoadingState';
import { createProject, listProjects, type ProjectListResponse } from '@/services/projectService';

export default function Projects() {
  const { activeTenantId, activeTenant, loading: workspaceLoading } = useActiveWorkspace();
  const [result, setResult] = useState<ProjectListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    if (!activeTenantId) {
      setResult(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setResult(await listProjects(activeTenantId, { status, search }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Projekte konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [activeTenantId, status, search]);

  useEffect(() => { void load(); }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeTenantId) return;
    setCreating(true);
    setError(null);
    try {
      await createProject(activeTenantId, { name, slug });
      setName('');
      setSlug('');
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Projekt konnte nicht erstellt werden.');
    } finally {
      setCreating(false);
    }
  };

  if (workspaceLoading || loading) return <LoadingState fullHeight />;
  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold"><FolderKanban className="h-6 w-6" />Projekte</h1>
          <p className="mt-1 text-sm text-slate-500">{activeTenant?.name ?? 'Aktiver Workspace'}</p>
        </div>
        <Button variant="outline" onClick={() => void load()}>Aktualisieren</Button>
      </header>

      {result?.capabilities.write && (
        <form onSubmit={submit} className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 md:grid-cols-[1fr_1fr_auto]">
          <Input aria-label="Projektname" placeholder="Projektname" value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} />
          <Input aria-label="Projekt-Slug" placeholder="projekt-slug" value={slug} onChange={(event) => setSlug(event.target.value)} required maxLength={80} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" />
          <Button type="submit" disabled={creating}><Plus className="mr-2 h-4 w-4" />{creating ? 'Wird erstellt…' : 'Projekt erstellen'}</Button>
        </form>
      )}

      <div className="flex flex-wrap gap-3">
        <label className="relative min-w-64 flex-1">
          <span className="sr-only">Projekte durchsuchen</span>
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input className="pl-9" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name oder Slug" />
        </label>
        <select aria-label="Status filtern" className="rounded-md border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-700" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">Alle Status</option>
          <option value="active">Aktiv</option>
          <option value="archived">Archiviert</option>
        </select>
      </div>

      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error}</div>}

      {!result || result.rows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 p-10 text-center text-sm text-slate-500 dark:border-slate-700">Keine Projekte gefunden.</div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {result.rows.map((project) => (
            <Link key={project.id} to={`/projects/${project.id}`} className="rounded-2xl border border-slate-200 bg-white p-5 transition hover:border-slate-400 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-600">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="font-semibold text-slate-900 dark:text-slate-100">{project.name}</h2>
                  <p className="mt-1 text-sm text-slate-500">{project.slug}</p>
                </div>
                <Badge variant={project.status === 'active' ? 'default' : 'secondary'}>{project.status === 'active' ? 'Aktiv' : 'Archiviert'}</Badge>
              </div>
              {project.counts && (
                <dl className="mt-5 grid grid-cols-3 gap-3 text-xs text-slate-500">
                  <div><dt>Seiten</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.pages}</dd></div>
                  <div><dt>Objekte</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.objects}</dd></div>
                  <div><dt>Bindungen</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.bindings}</dd></div>
                </dl>
              )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

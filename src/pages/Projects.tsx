import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FolderKanban, Plus, RotateCcw, Search, Trash2 } from 'lucide-react';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { LoadingState } from '@/components/ui/LoadingState';
import { createProject, listProjects, restoreProject, type ProjectListResponse } from '@/services/projectService';
import { slugifyProjectName } from '@/lib/projectSlug';

const PROJECTS_PAGE_SIZE = 50;

export default function Projects() {
  const { activeTenantId, activeTenant, loading: workspaceLoading } = useActiveWorkspace();
  const [result, setResult] = useState<ProjectListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'active' | 'archived'>('active');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++latestRequest.current;
    if (!activeTenantId) {
      setResult(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await listProjects(activeTenantId, {
        status,
        search,
        limit: PROJECTS_PAGE_SIZE,
        offset,
      });
      if (requestId === latestRequest.current) setResult(next);
    } catch (reason) {
      if (requestId === latestRequest.current) {
        setError(reason instanceof Error ? reason.message : 'Projekte konnten nicht geladen werden.');
      }
    } finally {
      if (requestId === latestRequest.current) setLoading(false);
    }
  }, [activeTenantId, status, search, offset]);

  useEffect(() => { setOffset(0); }, [activeTenantId]);
  useEffect(() => {
    void load();
    return () => { latestRequest.current += 1; };
  }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeTenantId) return;
    setCreating(true);
    setError(null);
    try {
      await createProject(activeTenantId, { name, slug: slugEdited ? slug : undefined });
      setName('');
      setSlug('');
      setSlugEdited(false);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Projekt konnte nicht erstellt werden.');
    } finally {
      setCreating(false);
    }
  };

  const restore = async (projectId: string) => {
    setBusyId(projectId);
    setError(null);
    setNotice(null);
    try {
      await restoreProject(projectId);
      setNotice('Projekt wiederhergestellt. Ressourcen benötigen eine neue Prüfung.');
      if (offset > 0 && result?.rows.length === 1) {
        setOffset((current) => Math.max(0, current - PROJECTS_PAGE_SIZE));
      } else {
        await load();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Wiederherstellung fehlgeschlagen.');
    } finally {
      setBusyId(null);
    }
  };

  const pageCount = result ? Math.max(1, Math.ceil(result.total / PROJECTS_PAGE_SIZE)) : 1;
  const currentPage = Math.floor(offset / PROJECTS_PAGE_SIZE) + 1;

  if (workspaceLoading || (loading && !result)) return <LoadingState fullHeight />;
  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6" aria-busy={loading}>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold"><FolderKanban className="h-6 w-6" />Projekte</h1>
          <p className="mt-1 text-sm text-slate-500">{activeTenant?.name ?? 'Aktiver Workspace'}</p>
        </div>
        <Button variant="outline" disabled={loading} onClick={() => void load()}>Aktualisieren</Button>
      </header>

      {result?.capabilities.write && (
        <form onSubmit={submit} className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 md:grid-cols-[1fr_1fr_auto]">
          <Input
            aria-label="Projektname"
            placeholder="Projektname"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (!slugEdited) setSlug(slugifyProjectName(event.target.value));
            }}
            required
            maxLength={120}
          />
          <Input
            aria-label="Projekt-Slug"
            placeholder="projekt-slug"
            value={slug}
            onChange={(event) => {
              setSlugEdited(true);
              setSlug(event.target.value);
            }}
            required
            maxLength={80}
            pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
          />
          <Button type="submit" disabled={creating}><Plus className="mr-2 h-4 w-4" />{creating ? 'Wird erstellt…' : 'Projekt erstellen'}</Button>
        </form>
      )}

      <div className="flex flex-wrap gap-3">
        <label className="relative min-w-64 flex-1">
          <span className="sr-only">Projekte durchsuchen</span>
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input className="pl-9" value={search} onChange={(event) => { setSearch(event.target.value); setOffset(0); }} placeholder="Name oder Slug" />
        </label>
        <div role="tablist" aria-label="Projektstatus" className="flex rounded-lg border border-slate-300 p-1 dark:border-slate-700">
          <button
            type="button"
            role="tab"
            aria-selected={status === 'active'}
            className={`rounded-md px-3 py-1.5 text-sm ${status === 'active' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-300'}`}
            onClick={() => { setStatus('active'); setOffset(0); }}
          >
            Aktiv
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={status === 'archived'}
            className={`rounded-md px-3 py-1.5 text-sm ${status === 'archived' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-300'}`}
            onClick={() => { setStatus('archived'); setOffset(0); }}
          >
            Archiviert
          </button>
        </div>
      </div>

      {loading && result && <p role="status" className="text-sm text-slate-500">Projekte werden geladen…</p>}
      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error}</div>}
      {notice && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">{notice}</div>}

      {!result || result.rows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 p-10 text-center text-sm text-slate-500 dark:border-slate-700">Keine Projekte gefunden.</div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {result.rows.map((project) => (
            <article key={project.id} className="rounded-2xl border border-slate-200 bg-white p-5 transition hover:border-slate-400 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-600">
              <Link to={`/projects/${project.id}#apps`} className="block">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="font-semibold text-slate-900 dark:text-slate-100">{project.name}</h2>
                    <p className="mt-1 text-sm text-slate-500">{project.slug}</p>
                  </div>
                  <Badge variant={project.status === 'active' ? 'default' : 'secondary'}>{project.status === 'active' ? 'Aktiv' : 'Archiviert'}</Badge>
                </div>
                {project.counts && (
                  <dl className="mt-5 grid grid-cols-2 gap-3 text-xs text-slate-500 md:grid-cols-4">
                    <div><dt>Seiten</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.pages}</dd></div>
                    <div><dt>Objekte</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.objects}</dd></div>
                    <div><dt>Bindungen</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.bindings}</dd></div>
                    <div><dt>Deploy-Ziele</dt><dd className="mt-1 text-lg font-medium text-slate-900 dark:text-slate-100">{project.counts.deployTargets}</dd></div>
                  </dl>
                )}
                <span className="mt-4 inline-block text-xs underline">Apps & Deploy-Ziele</span>
              </Link>
              {project.capabilities.admin && project.status === 'archived' && (
                <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-100 pt-4 dark:border-slate-800">
                  <Button size="sm" variant="outline" disabled={busyId === project.id} onClick={() => void restore(project.id)}>
                    <RotateCcw className="mr-2 h-3.5 w-3.5" />Wiederherstellen
                  </Button>
                  <Button asChild size="sm" variant="destructive">
                    <Link to={`/projects/${project.id}#project-delete`}><Trash2 className="mr-2 h-3.5 w-3.5" />Endgültig löschen</Link>
                  </Button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}

      {result && pageCount > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <p className="text-xs text-slate-500">Seite {currentPage} von {pageCount} · {result.total} gesamt</p>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              aria-label="Zurück"
              disabled={offset === 0}
              onClick={() => setOffset((current) => Math.max(0, current - PROJECTS_PAGE_SIZE))}
            >
              <ChevronLeft className="mr-1 h-4 w-4" />Zurück
            </Button>
            <Button
              variant="outline"
              size="sm"
              aria-label="Weiter"
              disabled={currentPage >= pageCount}
              onClick={() => setOffset((current) => current + PROJECTS_PAGE_SIZE)}
            >
              Weiter<ChevronRight className="ml-1 h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

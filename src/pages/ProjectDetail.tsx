import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Archive, RefreshCw, Trash2 } from 'lucide-react';
import { ProjectSections } from '@/components/projects/ProjectSections';
import { ProjectContentInventory } from '@/components/projects/ProjectContentInventory';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { LoadingState } from '@/components/ui/LoadingState';
const ProjectControlCenterPanel = lazy(() => import('@/components/projects/ProjectControlCenterPanel'));

import {
  archiveProject,
  deleteProject,
  deployProject,
  detachProjectBinding,
  getProject,
  restoreProject,
  updateProject,
  verifyProjectBinding,
  type ProjectDetailResponse,
} from '@/services/projectService';
import {
  createProjectRepositoryArchive,
  getProjectControlCenter,
  type ProjectControlCenterDto,
  type ProjectRepositoryArchiveMetadata,
} from '@/services/controlCenterService';

export default function ProjectDetail() {
  const { projectId = '' } = useParams();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [controlCenter, setControlCenter] = useState<ProjectControlCenterDto | null>(null);
  const [controlCenterError, setControlCenterError] = useState<string | null>(null);
  const [archive, setArchive] = useState<ProjectRepositoryArchiveMetadata | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [deployTargetKey, setDeployTargetKey] = useState('');
  const [manifest, setManifest] = useState('');
  const [contentDisposition, setContentDisposition] = useState('');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [resourceDispositions, setResourceDispositions] = useState<Record<string, 'detach' | 'external_delete'>>({});
  const [providerResourceDispositions, setProviderResourceDispositions] = useState<Record<string, 'retain' | 'external_delete'>>({});

  const refresh = useCallback(async () => {
    if (!projectId) return;
    setError(null);
    setControlCenterError(null);
    const applyDetail = (next: ProjectDetailResponse) => {
      setDetail(next);
      setName(next.project.name);
      setSlug(next.project.slug);
    };
    try {
      try {
        const next = await getProjectControlCenter(projectId);
        setControlCenter(next);
        applyDetail({ project: next.project, resources: next.resources });
      } catch (reason) {
        const next = await getProject(projectId);
        setControlCenter(null);
        setControlCenterError(reason instanceof Error ? reason.message : 'Control Center konnte nicht geladen werden.');
        applyDetail(next);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Projekt konnte nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (loading) return;
    const id = window.location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [loading]);

  const run = async (action: () => Promise<unknown>, success: string, reload = true) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(success);
      if (reload) await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Der Vorgang ist fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <LoadingState fullHeight />;
  if (!detail) {
    return <div className="p-6"><div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-800">{error ?? 'Projekt nicht gefunden.'}</div><Link className="mt-4 inline-block text-sm underline" to="/projects">Zurück zu Projekten</Link></div>;
  }
  const { project, resources } = detail;
  const { capabilities } = project;

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <Link to="/projects" className="inline-flex items-center gap-2 text-sm text-slate-500 hover:underline"><ArrowLeft className="h-4 w-4" />Alle Projekte</Link>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3"><h1 className="text-2xl font-semibold">{project.name}</h1><Badge variant={project.status === 'active' ? 'default' : 'secondary'}>{project.status === 'active' ? 'Aktiv' : 'Archiviert'}</Badge></div>
          <p className="mt-1 text-sm text-slate-500">{project.slug}</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void run(refresh, 'Projekt aktualisiert.', false)}><RefreshCw className="mr-2 h-4 w-4" />Aktualisieren</Button>
          {capabilities.admin && project.status === 'active' && <Button variant="outline" disabled={busy} onClick={() => { if (window.confirm('Projekt archivieren? Ressourcen und Inhalte bleiben erhalten.')) void run(() => archiveProject(project.id), 'Projekt archiviert.'); }}><Archive className="mr-2 h-4 w-4" />Archivieren</Button>}
          {capabilities.admin && project.status === 'archived' && <>
            <Button variant="outline" disabled={busy} onClick={() => void run(() => restoreProject(project.id), 'Projekt wiederhergestellt. Ressourcen benötigen eine neue Prüfung.')}>Wiederherstellen</Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => document.getElementById('project-delete')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              <Trash2 className="mr-2 h-4 w-4" />Endgültig löschen
            </Button>
          </>}
        </div>
      </header>

      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error}</div>}
      {notice && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">{notice}</div>}

      {capabilities.write && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-lg font-semibold">Projektmetadaten</h2>
          <form className="mt-4 grid gap-3 md:grid-cols-[1fr_1fr_auto]" onSubmit={(event) => { event.preventDefault(); void run(() => updateProject(project.id, { name, slug, expectedUpdatedAt: project.updatedAt }), 'Projektmetadaten gespeichert.'); }}>
            <Input aria-label="Projektname" value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} />
            <Input aria-label="Projekt-Slug" value={slug} onChange={(event) => setSlug(event.target.value)} required maxLength={80} />
            <Button type="submit" disabled={busy}>Speichern</Button>
          </form>
        </section>
      )}

      <ProjectSections project={project} capabilities={capabilities} refresh={refresh} />

      <Suspense fallback={<div role="status" className="rounded-2xl border border-slate-200 p-5 text-sm text-slate-500 dark:border-slate-800">Control Center wird geladen …</div>}>
        <ProjectControlCenterPanel
          controlCenter={controlCenter}
          archive={archive}
          busy={busy}
          error={controlCenterError}
          onCreateArchive={(options) => void run(async () => {
            const created = await createProjectRepositoryArchive(project.id, project.tenantId, options);
            const url = URL.createObjectURL(created.blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = created.filename;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 0);
            setArchive(created.metadata);
          }, 'Repository-Archiv erstellt.', false)}
        />
      </Suspense>

      {capabilities.resourcesRead && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-lg font-semibold">Ressourcen</h2>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-800"><th className="py-2 pr-4">Handle</th><th className="py-2 pr-4">Art</th><th className="py-2 pr-4">Anbieter</th><th className="py-2 pr-4">Status</th><th className="py-2">Aktionen</th></tr></thead>
              <tbody>{resources.bindings.map((binding) => (
                <tr key={binding.id} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                  <td className="py-3 pr-4 font-medium">{binding.handle}</td><td className="py-3 pr-4">{binding.kind}</td><td className="py-3 pr-4">{binding.providerDisplayName ?? binding.providerKey}</td><td className="py-3 pr-4">{binding.statusMessage}</td>
                  <td className="py-3"><div className="flex flex-wrap gap-2">
                    {capabilities.resourcesManage && project.status === 'active' && binding.status !== 'detached' && <>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => verifyProjectBinding(project.id, binding.id), 'Bindung geprüft.')}>Prüfen</Button>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => { const reason = window.prompt('Grund für das Trennen'); if (reason?.trim() && window.confirm('Bindung endgültig trennen? Die externe Ressource bleibt unverändert.')) void run(() => detachProjectBinding(project.id, binding.id, reason.trim()), 'Bindung getrennt.'); }}>Trennen</Button>
                    </>}
                  </div></td>
                </tr>
              ))}</tbody>
            </table>
            {resources.bindings.length === 0 && <p className="py-4 text-sm text-slate-500">Keine Ressourcen verknüpft.</p>}
          </div>
        </section>
      )}

      <ProjectContentInventory projectId={project.id} capabilities={capabilities} onChanged={refresh} />

      {capabilities.deploy && project.status === 'active' && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-lg font-semibold">Bereitstellen</h2>
          <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void run(async () => { await deployProject(project.id, { deployTargetKey, manifest: JSON.parse(manifest) as unknown }); }, 'Bereitstellung kompiliert.'); }}>
            <Input aria-label="Deploy-Ziel" value={deployTargetKey} onChange={(event) => setDeployTargetKey(event.target.value)} required />
            <Textarea aria-label="Binding-Manifest" value={manifest} onChange={(event) => setManifest(event.target.value)} required rows={6} />
            <Button type="submit" disabled={busy}>Kompilieren</Button>
          </form>
        </section>
      )}

      {capabilities.admin && project.status === 'archived' && (
        <section id="project-delete" className="scroll-mt-6 rounded-2xl border border-red-200 bg-white p-5 dark:border-red-900 dark:bg-slate-900">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-red-800 dark:text-red-300"><Trash2 className="h-5 w-5" />Projekt endgültig löschen</h2>
          <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); if (!window.confirm('Projekt und die ausgewählten Inhalte/Ressourcen endgültig behandeln?')) return; void run(async () => { await deleteProject(project.id, { contentDisposition: contentDisposition as 'reassign' | 'share' | 'delete', targetProjectId: targetProjectId || null, resourceDispositions, providerResourceDispositions, reason: deleteReason }); navigate('/projects'); }, 'Projekt gelöscht.', false); }}>
            <select aria-label="Content-Behandlung" className="w-full rounded-md border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-700" value={contentDisposition} onChange={(event) => setContentDisposition(event.target.value)} required><option value="">Content-Behandlung wählen</option><option value="share">Workspace-weit freigeben</option><option value="reassign">An ein anderes Projekt übertragen</option><option value="delete">Content löschen</option></select>
            {contentDisposition === 'reassign' && <Input aria-label="Zielprojekt-ID" value={targetProjectId} onChange={(event) => setTargetProjectId(event.target.value)} required />}
            {resources.bindings.filter((binding) => binding.status !== 'detached').map((binding) => <label key={binding.id} className="grid gap-2 text-sm md:grid-cols-[1fr_1fr] md:items-center"><span>{binding.handle}</span><select aria-label={`Ressourcenbehandlung ${binding.handle}`} className="rounded-md border border-slate-300 bg-transparent px-3 py-2 dark:border-slate-700" value={resourceDispositions[binding.id] ?? ''} onChange={(event) => setResourceDispositions((current) => ({ ...current, [binding.id]: event.target.value as 'detach' | 'external_delete' }))} required><option value="">Ressourcenbehandlung wählen</option><option value="detach">Nur getrennt, extern behalten</option><option value="external_delete">Extern löschen</option></select></label>)}
            {(resources.providerResources ?? []).map((resource) => {
              const key = `${resource.providerKey}:${resource.providerResourceId}`;
              return (
                <label key={key} className="grid gap-2 text-sm md:grid-cols-[1fr_1fr] md:items-center">
                  <span>{resource.label} <span className="text-xs text-slate-500">({resource.resourceKind === 'deploy_target' ? 'Deploy-Ziel' : 'Registrierte Ressource'})</span></span>
                  <select
                    aria-label={`Behandlung ${resource.label}`}
                    className="rounded-md border border-slate-300 bg-transparent px-3 py-2 dark:border-slate-700"
                    value={providerResourceDispositions[key] ?? ''}
                    onChange={(event) => setProviderResourceDispositions((current) => ({ ...current, [key]: event.target.value as 'retain' | 'external_delete' }))}
                    required
                  >
                    <option value="">Behandlung wählen</option>
                    <option value="retain">Behalten und Zuordnung lösen</option>
                    {resource.deleteSupported && <option value="external_delete">Extern löschen</option>}
                  </select>
                </label>
              );
            })}
            {(resources.lifecycleOperations ?? []).length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                <p className="font-medium">Offene Lebenszyklusoperationen</p>
                <ul className="mt-2 space-y-1 text-xs">
                  {(resources.lifecycleOperations ?? []).map((operation) => (
                    <li key={operation.id}>{operation.providerKey} · {operation.operation} · {operation.status} · Generation {operation.generation}</li>
                  ))}
                </ul>
                {(resources.lifecycleOperations ?? []).some((operation) => operation.status !== 'confirmed') && (
                  <p className="mt-2">Offene oder fehlgeschlagene Operationen erfordern zuerst eine manuelle Abstimmung.</p>
                )}
              </div>
            )}
            <Textarea aria-label="Löschgrund" value={deleteReason} onChange={(event) => setDeleteReason(event.target.value)} required rows={3} />
            <Button
              type="submit"
              variant="destructive"
              disabled={busy || (resources.lifecycleOperations ?? []).some((operation) => operation.status !== 'confirmed')}
            >
              Endgültig löschen
            </Button>
          </form>
        </section>
      )}
    </div>
  );
}

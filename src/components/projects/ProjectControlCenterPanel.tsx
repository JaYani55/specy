import { useState } from 'react';
import type { ProjectControlCenterDto, RepositorySnapshotMetadata } from '@/services/controlCenterService';
import type { ProjectCapabilities } from '@/types/project';

const BADGE_CLASS = 'inline-flex rounded-full border border-slate-300 px-2.5 py-0.5 text-xs font-semibold dark:border-slate-700';
const BUTTON_CLASS = 'inline-flex h-9 items-center rounded-md border border-slate-300 px-3 text-sm disabled:opacity-50 dark:border-slate-700';

const CAPABILITY_LABELS: Array<[keyof ProjectCapabilities, string]> = [
  ['read', 'Lesen'],
  ['write', 'Projekt ändern'],
  ['contentManage', 'Inhalte verwalten'],
  ['resourcesRead', 'Ressourcen lesen'],
  ['resourcesManage', 'Ressourcen verwalten'],
  ['deploy', 'Bereitstellen'],
  ['admin', 'Zugriff verwalten'],
];

interface PanelProps {
  controlCenter: ProjectControlCenterDto | null;
  snapshot: RepositorySnapshotMetadata | null;
  busy: boolean;
  error?: string | null;
  onCreateSnapshot: (options: { includeCollections: boolean; includeObjects: boolean }) => void;
}

export default function ProjectControlCenterPanel({ controlCenter, snapshot, busy, error, onCreateSnapshot }: PanelProps) {
  const [includeCollections, setIncludeCollections] = useState(false);
  const [includeObjects, setIncludeObjects] = useState(false);

  if (!controlCenter) {
    return <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error ?? 'Control Center nicht gefunden.'}</div>;
  }

  const { effectiveCapabilities, contentScope, resources } = controlCenter;
  const counts = controlCenter.project.counts;
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Projekt-Control-Center</h2>
        <span className={BADGE_CLASS}>
          {controlCenter.accessMode === 'restricted' ? 'Eingeschränkt' : 'Workspace'}
        </span>
      </div>

      {error && <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{error}</div>}

      <div className="mt-4 flex flex-wrap gap-2">
        {CAPABILITY_LABELS.map(([key, label]) => (
          <span key={key} className={BADGE_CLASS}>
            {label}: {effectiveCapabilities[key] ? 'Erlaubt' : 'Nicht erlaubt'}
          </span>
        ))}
      </div>

      <p className="mt-4 text-sm text-slate-600 dark:text-slate-300">
        Schemas {contentScope.schemas.length} · Seiten {contentScope.collections.length} · Objekte {contentScope.objects.length} · Geteilt {contentScope.sharedReferences.length}
        {' · '}Formulare {counts?.forms ?? 0} · Produkte {counts?.products ?? 0} · Registrierungslinks {counts?.registrationLinks ?? 0}
        {' · '}Bindings {resources.bindings.length} · Deploy-Ziele {resources.deployTargets.length} · Registriert {resources.providerResources?.length ?? 0}
      </p>
      {contentScope.truncated && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">Weitere Inhalte sind nicht in dieser Übersicht enthalten.</p>}

      <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-800">
        <h3 className="text-sm font-semibold">Repository-Snapshot</h3>
        <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeCollections} onChange={(event) => setIncludeCollections(event.target.checked)} />Seiteninhalte einbeziehen</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeObjects} onChange={(event) => setIncludeObjects(event.target.checked)} />Objekte einbeziehen</label>
          <button
            type="button"
            disabled={busy}
            className={BUTTON_CLASS}
            onClick={() => onCreateSnapshot({ includeCollections, includeObjects })}
          >
            {busy ? 'Wird erstellt …' : 'Snapshot erstellen'}
          </button>
        </div>
        {snapshot && (
          <dl className="mt-4 grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
            <div><dt className="text-slate-500">Dateien</dt><dd>{snapshot.fileCount}</dd></div>
            <div><dt className="text-slate-500">Größe</dt><dd>{Math.ceil(snapshot.compressedBytes / 1024)} KB</dd></div>
            <div><dt className="text-slate-500">Seiteninhalte</dt><dd>{snapshot.includeCollections ? 'Ja' : 'Nein'}</dd></div>
            <div><dt className="text-slate-500">Objekte</dt><dd>{snapshot.includeObjects ? 'Ja' : 'Nein'}</dd></div>
            <div className="md:col-span-4"><dt className="text-slate-500">Gültig bis</dt><dd>{new Date(snapshot.expiresAt).toLocaleString('de-DE')}</dd></div>
          </dl>
        )}
      </div>
    </section>
  );
}

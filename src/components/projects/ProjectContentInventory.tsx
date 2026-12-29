import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  assignProjectContentBatch,
  listProjectContentInventory,
} from '@/services/projectService';
import type {
  ProjectCapabilities,
  ProjectContentInventoryItemDto,
  ProjectInventoryType,
} from '@/types/project';

const PAGE_SIZE = 50;
const MAX_BATCH = 25;
const TABS: Array<{ value: ProjectInventoryType; label: string }> = [
  { value: 'forms', label: 'Formulare' },
  { value: 'registration_links', label: 'Registrierung' },
  { value: 'products', label: 'Produkte' },
  { value: 'pages', label: 'Seiten' },
  { value: 'page_schemas', label: 'Seitenschemas' },
  { value: 'objects', label: 'Objekte' },
];
const STATUS_LABEL: Record<string, string> = {
  active: 'Aktiv',
  published: 'Veröffentlicht',
  archived: 'Archiviert',
  revoked: 'Widerrufen',
  draft: 'Entwurf',
  pending: 'Ausstehend',
  waiting: 'Wartend',
  registered: 'Registriert',
};

interface InventoryPanelProps {
  projectId: string;
  capabilities: ProjectCapabilities;
  assignment: 'available' | 'assigned';
  reloadKey: number;
  onChanged: () => Promise<void>;
  onOpenAvailable?: () => void;
  embedded?: boolean;
}

function InventoryPanel({
  projectId,
  capabilities,
  assignment,
  reloadKey,
  onChanged,
  onOpenAvailable,
  embedded = false,
}: InventoryPanelProps) {
  const [type, setType] = useState<ProjectInventoryType>('forms');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<ProjectContentInventoryItemDto[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const result = await listProjectContentInventory(projectId, {
        type, assignment, search, limit: PAGE_SIZE, offset,
      });
      if (currentRequest !== requestId.current) return;
      setRows(result.rows);
      setTotal(result.total);
      setSelected(new Set());
    } catch (reason) {
      if (currentRequest === requestId.current) {
        setError(reason instanceof Error ? reason.message : 'Inhalte konnten nicht geladen werden.');
      }
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [projectId, type, assignment, search, offset]);

  useEffect(() => { void load(); }, [load, reloadKey]);

  const assign = async (items: ProjectContentInventoryItemDto[], targetProjectId: string | null) => {
    if (items.length === 0) return;
    const registrationKeys = items.flatMap((item) => {
      if (item.type !== 'forms' && item.type !== 'registration_links') return [];
      return item.aggregateId?.startsWith('registration:') ? [item.aggregateId] : [];
    });
    if (new Set(registrationKeys).size !== registrationKeys.length) {
      setError('Registrierungslink und Formular werden gemeinsam verschoben. Bitte wähle nur einen der beiden Einträge.');
      return;
    }
    const dependentItems = items.reduce((total, item) => total + item.dependencyCount, 0);
    const schemaDependency = items.some((item) => item.type === 'page_schemas');
    const productDependency = items.some((item) => item.type === 'products');
    const dependencyMessage = schemaDependency
      ? `${items.length} Inhalte mit ${dependentItems} abhängigen Elementen zuweisen? Die abhängigen Produktaggregate/Seiten werden zusammen mit dem Schema atomar zugewiesen.`
      : productDependency
        ? `${items.length} Inhalte mit ${dependentItems} abhängigen Elementen zuweisen? Das Produktaggregat inklusive abhängiger Seiten wird atomar zugewiesen.`
        : `${items.length} Inhalte mit ${dependentItems} abhängigen Elementen zuweisen? Alle Abhängigkeiten werden gemeinsam geprüft.`;
    if (dependentItems > 0 && !window.confirm(dependencyMessage)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await assignProjectContentBatch(projectId, {
        items: items.map((item) => ({
          type: item.type,
          id: item.id,
          expectedUpdatedAt: item.updatedAt,
          ...(item.type === 'page_schemas' && item.dependencyCount > 0 ? { includeDependencies: true } : {}),
        })),
        targetProjectId,
        reason: targetProjectId ? 'Projektzuweisung über die Inhaltsübersicht.' : 'Workspace-weite Freigabe über die Inhaltsübersicht.',
      });
      setNotice(`Zuweisung gespeichert: ${result.updatedItems} Inhalte, ${result.productAggregates} Produktaggregate, ${result.eventPages} Ereignisseiten, ${result.schemas} Schemas, ${result.dependentPages ?? 0} abhängige Seiten, ${result.registrationAggregates ?? 0} Registrierungen.`);
      await onChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Zuweisung fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  };

  const selectedRows = rows.filter((row) => selected.has(`${row.type}:${row.id}`));
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const available = assignment === 'available';

  return (
    <section className={embedded ? 'min-w-0' : 'rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900'}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{available ? 'Verfügbare Inhalte' : 'Projektinhalte'}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {available
              ? 'Nicht zugewiesene Workspace-Inhalte für dieses Projekt auswählen.'
              : 'Zugewiesene Inhalte erscheinen in der Bindungs-Topologie.'}
          </p>
        </div>
        {!available && capabilities.write && onOpenAvailable && (
          <Button type="button" variant="outline" onClick={onOpenAvailable}>Workspace-Inhalte zuweisen</Button>
        )}
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Inhaltstyp">
        {TABS.map((tab) => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={type === tab.value}
            className={`rounded-md px-3 py-1.5 text-sm ${type === tab.value ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}
            onClick={() => { setType(tab.value); setOffset(0); setNotice(null); }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <form className="mt-4 flex gap-2" onSubmit={(event) => { event.preventDefault(); setSearch(searchInput.trim()); setOffset(0); }}>
        <label className="relative flex-1">
          <span className="sr-only">Inhalte durchsuchen</span>
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <Input className="pl-9" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="Name oder Slug" />
        </label>
        <Button type="submit" variant="outline">Suchen</Button>
      </form>

      {error && <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
      {notice && <div role="status" className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</div>}

      <div className="mt-4 overflow-x-auto">
        {loading ? <p className="py-6 text-sm text-slate-500">Inhalte werden geladen…</p> : rows.length === 0 ? (
          <p className="py-6 text-sm text-slate-500">{available ? 'Keine nicht zugewiesenen Inhalte gefunden.' : 'Diesem Projekt sind noch keine Inhalte zugewiesen.'}</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-800">
                {capabilities.write && available && <th className="py-2 pr-3">Auswahl</th>}
                <th className="py-2 pr-3">Name</th>
                <th className="py-2 pr-3">Slug</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Abhängigkeiten</th>
                {!available && capabilities.write && <th className="py-2">Aktion</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const key = `${row.type}:${row.id}`;
                const checked = selected.has(key);
                return (
                  <tr key={key} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                    {capabilities.write && available && (
                      <td className="py-3 pr-3">
                        <input
                          type="checkbox"
                          aria-label={`${row.name} auswählen`}
                          disabled={!row.assignable || busy || (!checked && selected.size >= MAX_BATCH)}
                          checked={checked}
                          onChange={(event) => setSelected((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(key);
                            else next.delete(key);
                            return next;
                          })}
                        />
                      </td>
                    )}
                    <td className="py-3 pr-3">
                      <div className="font-medium">{row.name}</div>
                      {row.blockedReason && <div className="mt-1 text-xs text-amber-700">{row.blockedReason}</div>}
                    </td>
                    <td className="py-3 pr-3 text-slate-500">{row.slug ?? '—'}</td>
                    <td className="py-3 pr-3">{STATUS_LABEL[row.status] ?? row.status}</td>
                    <td className="py-3 pr-3">{row.dependencyCount}</td>
                    {!available && capabilities.write && (
                      <td className="py-3">
                        <Button size="sm" variant="outline" disabled={busy || !row.assignable} onClick={() => void assign([row], null)}>
                          Freigeben
                        </Button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-slate-500">Seite {currentPage} von {pageCount} · {total} gesamt</p>
        <div className="flex flex-wrap items-center gap-2">
          {capabilities.write && available && (
            <Button size="sm" disabled={busy || selectedRows.length === 0} onClick={() => void assign(selectedRows, projectId)}>
              Ausgewählte zuweisen{selectedRows.length > 0 ? ` (${selectedRows.length})` : ''}
            </Button>
          )}
          <Button size="sm" variant="outline" aria-label="Vorherige Inhaltsseite" disabled={offset === 0 || loading} onClick={() => setOffset((current) => Math.max(0, current - PAGE_SIZE))}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button size="sm" variant="outline" aria-label="Nächste Inhaltsseite" disabled={currentPage >= pageCount || loading} onClick={() => setOffset((current) => current + PAGE_SIZE)}>
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </section>
  );
}

export function ProjectContentInventory({
  projectId,
  capabilities,
  onChanged,
}: {
  projectId: string;
  capabilities: ProjectCapabilities;
  onChanged: () => Promise<void>;
}) {
  const [availableOpen, setAvailableOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const changed = useCallback(async () => {
    setReloadKey((current) => current + 1);
    await onChanged();
  }, [onChanged]);

  return (
    <>
      <InventoryPanel
        projectId={projectId}
        capabilities={capabilities}
        assignment="assigned"
        reloadKey={reloadKey}
        onChanged={changed}
        onOpenAvailable={() => setAvailableOpen(true)}
      />
      {availableOpen && (
        <Dialog open onOpenChange={(open) => { if (!open) setAvailableOpen(false); }}>
          <DialogContent className="flex max-h-[90vh] w-[calc(100%-2rem)] max-w-6xl flex-col overflow-hidden">
            <DialogHeader>
              <DialogTitle>Nicht zugewiesene Workspace-Inhalte</DialogTitle>
              <DialogDescription>
                Nach der Zuweisung erscheinen die Inhalte unter Projektinhalte und in der Bindungs-Topologie.
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 overflow-y-auto pr-1">
              <InventoryPanel
                projectId={projectId}
                capabilities={capabilities}
                assignment="available"
                reloadKey={reloadKey}
                onChanged={changed}
                embedded
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
const TABS: Array<{ value: ProjectInventoryType; label: string }> = [
  { value: 'forms', label: 'Formulare' },
  { value: 'products', label: 'Produkte' },
  { value: 'pages', label: 'Seiten' },
  { value: 'page_schemas', label: 'Seitenschemas' },
  { value: 'objects', label: 'Objekte' },
];

export function ProjectContentInventory({
  projectId,
  capabilities,
  onChanged,
}: {
  projectId: string;
  capabilities: ProjectCapabilities;
  onChanged: () => Promise<void>;
}) {
  const [type, setType] = useState<ProjectInventoryType>('forms');
  const [assignment, setAssignment] = useState<'available' | 'assigned'>('available');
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listProjectContentInventory(projectId, { type, assignment, search, limit: PAGE_SIZE, offset });
      setRows(result.rows);
      setTotal(result.total);
      setSelected(new Set());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Inhalte konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [projectId, type, assignment, search, offset]);

  useEffect(() => { void load(); }, [load]);

  const assign = async (items: ProjectContentInventoryItemDto[], targetProjectId: string | null) => {
    if (items.length === 0) return;
    const dependentItems = items.reduce((total, item) => total + item.dependencyCount, 0);
    if (dependentItems > 0 && !window.confirm(
      `${items.length} Inhalte mit ${dependentItems} abhängigen Elementen zuweisen? Alle Abhängigkeiten werden gemeinsam geprüft.`,
    )) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await assignProjectContentBatch(projectId, {
        items: items.map((item) => ({ type: item.type, id: item.id, expectedUpdatedAt: item.updatedAt })),
        targetProjectId,
        reason: targetProjectId ? 'Projektzuweisung über die Inhaltsübersicht.' : 'Workspace-weite Freigabe über die Inhaltsübersicht.',
      });
      setNotice(`Zuweisung gespeichert: ${result.updatedItems} Inhalte, ${result.productAggregates} Produktaggregate, ${result.eventPages} Ereignisseiten, ${result.schemas} Schemas.`);
      await Promise.all([load(), onChanged()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Zuweisung fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  };

  const selectedRows = rows.filter((row) => selected.has(`${row.type}:${row.id}`));
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Projektinhalte</h2>
          <p className="mt-1 text-sm text-slate-500">Workspace-Inhalte suchen und diesem Projekt zuweisen.</p>
        </div>
        <div className="flex rounded-lg border border-slate-300 p-1 dark:border-slate-700" role="tablist" aria-label="Content-Zuweisung">
          <button type="button" role="tab" aria-selected={assignment === 'available'} className={`rounded-md px-3 py-1.5 text-sm ${assignment === 'available' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : ''}`} onClick={() => { setAssignment('available'); setOffset(0); }}>
            Verfügbar
          </button>
          <button type="button" role="tab" aria-selected={assignment === 'assigned'} className={`rounded-md px-3 py-1.5 text-sm ${assignment === 'assigned' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : ''}`} onClick={() => { setAssignment('assigned'); setOffset(0); }}>
            Zugewiesen
          </button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Inhaltstyp">
        {TABS.map((tab) => (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={type === tab.value}
            className={`rounded-md px-3 py-1.5 text-sm ${type === tab.value ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}
            onClick={() => { setType(tab.value); setOffset(0); }}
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
          <p className="py-6 text-sm text-slate-500">Keine Inhalte gefunden.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-800">
                {capabilities.write && assignment === 'available' && <th className="py-2 pr-3">Auswahl</th>}
                <th className="py-2 pr-3">Name</th>
                <th className="py-2 pr-3">Slug</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Abhängigkeiten</th>
                {assignment === 'assigned' && capabilities.write && <th className="py-2">Aktion</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const key = `${row.type}:${row.id}`;
                return (
                  <tr key={key} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                    {capabilities.write && assignment === 'available' && (
                      <td className="py-3 pr-3">
                        <input
                          type="checkbox"
                          aria-label={`${row.name} auswählen`}
                          disabled={!row.assignable || busy}
                          checked={selected.has(key)}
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
                    <td className="py-3 pr-3">{row.status}</td>
                    <td className="py-3 pr-3">{row.dependencyCount}</td>
                    {assignment === 'assigned' && capabilities.write && (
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
          {capabilities.write && assignment === 'available' && (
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

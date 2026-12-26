import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Database,
  Loader2,
  PlugZap,
  RefreshCw,
  Search,
  ShieldAlert,
  Unplug,
} from 'lucide-react';
import { usePermissions } from '@/hooks/usePermissions';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import {
  checkBindingProvider,
  detachAdminBinding,
  getBindingOverview,
  listAdminBindings,
  listAdminDeployTargets,
  recoverBindingProvider,
  verifyAdminBinding,
  type AdminBindingRow,
  type AdminDeployTargetRow,
  type BindingOverview,
  type BindingStatus,
  type ProviderHealthStatus,
} from '@/services/adminBindingsService';

const STATUS_LABELS: Record<BindingStatus, string> = {
  pending: 'Ausstehend',
  ready: 'Bereit',
  degraded: 'Eingeschränkt',
  auth_error: 'Authentifizierungsfehler',
  detached: 'Getrennt',
  error: 'Fehler',
};

const HEALTH_LABELS: Record<ProviderHealthStatus, string> = {
  unknown: 'Nicht geprüft',
  active: 'Aktiv',
  unconfigured: 'Nicht konfiguriert',
  auth_error: 'Authentifizierungsfehler',
  degraded: 'Eingeschränkt',
};

function statusVariant(status: BindingStatus | ProviderHealthStatus): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'ready' || status === 'active') return 'default';
  if (status === 'auth_error' || status === 'error') return 'destructive';
  if (status === 'degraded' || status === 'pending' || status === 'unconfigured') return 'secondary';
  return 'outline';
}

function formatDate(value: string | null): string {
  if (!value) return 'Nie';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Nie' : date.toLocaleString('de-DE');
}

const VerwaltungBindings: React.FC = () => {
  const navigate = useNavigate();
  const permissions = usePermissions();
  const isSuperAdmin = permissions.userRoles.includes('super-admin');
  const [overview, setOverview] = useState<BindingOverview | null>(null);
  const [rows, setRows] = useState<AdminBindingRow[]>([]);
  const [targets, setTargets] = useState<AdminDeployTargetRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | BindingStatus>('all');
  const [providerFilter, setProviderFilter] = useState('all');
  const [detachRow, setDetachRow] = useState<AdminBindingRow | null>(null);
  const [detachReason, setDetachReason] = useState('');

  const loadBindings = useCallback(async () => {
    const result = await listAdminBindings({
      search: search.trim() || undefined,
      status: statusFilter === 'all' ? undefined : statusFilter,
      providerKey: providerFilter === 'all' ? undefined : providerFilter,
      limit: 100,
    });
    setRows(result.rows);
  }, [search, statusFilter, providerFilter]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [overviewResult, targetResult] = await Promise.all([
        getBindingOverview(),
        listAdminDeployTargets({ limit: 200 }),
      ]);
      setOverview(overviewResult);
      setTargets(targetResult.rows);
      await loadBindings();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Bindings konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [loadBindings]);

  useEffect(() => {
    if (!isSuperAdmin) {
      navigate('/admin');
      return;
    }
    void loadAll();
  }, [isSuperAdmin, navigate, loadAll]);

  const providerOptions = useMemo(() => {
    const keys = new Set<string>(rows.map((row) => row.providerKey));
    overview?.providers.forEach((provider) => keys.add(provider.providerKey));
    return [...keys].sort();
  }, [rows, overview]);

  const runProviderAction = async (providerKey: string, action: 'check' | 'recover') => {
    setBusy(`${action}:${providerKey}`);
    try {
      if (action === 'check') await checkBindingProvider(providerKey);
      else await recoverBindingProvider(providerKey);
      toast.success(action === 'check' ? 'Verbindung geprüft.' : 'Wiederherstellung abgeschlossen.');
      await loadAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Anbieteraktion fehlgeschlagen.');
    } finally {
      setBusy(null);
    }
  };

  const verify = async (row: AdminBindingRow) => {
    setBusy(`verify:${row.id}`);
    try {
      await verifyAdminBinding(row.id);
      toast.success('Binding geprüft.');
      await loadAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Prüfung fehlgeschlagen.');
    } finally {
      setBusy(null);
    }
  };

  const detach = async () => {
    if (!detachRow) return;
    setBusy(`detach:${detachRow.id}`);
    try {
      await detachAdminBinding(detachRow.id, detachReason);
      toast.success('Binding getrennt. Die externe Ressource bleibt unverändert.');
      setDetachRow(null);
      setDetachReason('');
      await loadAll();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Trennen fehlgeschlagen.');
    } finally {
      setBusy(null);
    }
  };

  if (!isSuperAdmin) return null;

  return (
    <div className="min-h-screen space-y-6 bg-slate-50 p-6 dark:bg-slate-950">
      <div className="flex flex-col gap-4 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 lg:flex-row lg:items-start lg:justify-between">
        <div className="space-y-4">
          <Button variant="outline" className="w-fit" onClick={() => navigate('/admin')}>
            <ArrowLeft className="mr-2 h-4 w-4" /> Zur Verwaltung
          </Button>
          <div className="flex items-start gap-4">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-slate-700 to-slate-950 text-white shadow-lg">
              <Database className="h-7 w-7" />
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100">Bindings</h1>
              <p className="max-w-3xl text-sm text-slate-600 dark:text-slate-300">
                Anbieter, Projekt-Ressourcen und Deploy-Ziele zentral prüfen. Geheimnisse und rohe Konfigurationen werden nicht angezeigt.
              </p>
            </div>
          </div>
        </div>
        <Button variant="outline" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Aktualisieren
        </Button>
      </div>

      {overview && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          {([
            ['Gesamt', overview.counts.total],
            ['Ausstehend', overview.counts.pending],
            ['Bereit', overview.counts.ready],
            ['Eingeschränkt', overview.counts.degraded],
            ['Auth-Fehler', overview.counts.auth_error],
            ['Getrennt', overview.counts.detached],
          ] as const).map(([label, value]) => (
            <Card key={label}>
              <CardContent className="pt-4">
                <div className="text-2xl font-semibold">{value}</div>
                <div className="text-xs text-muted-foreground">{label}</div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {overview?.registryErrors.length ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Anbieter-Registry prüfen</AlertTitle>
          <AlertDescription>{overview.registryErrors.join(' · ')}</AlertDescription>
        </Alert>
      ) : null}

      {overview && overview.counts.unregisteredProvider > 0 && (
        <Alert variant="destructive">
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Nicht installierte Anbieter</AlertTitle>
          <AlertDescription>
            {overview.counts.unregisteredProvider} Binding(s) verweisen auf einen nicht registrierten Anbieter. Deploy und Prüfung werden abgelehnt.
          </AlertDescription>
        </Alert>
      )}

      <Tabs defaultValue="providers" className="space-y-4">
        <TabsList>
          <TabsTrigger value="providers">Anbieterstatus</TabsTrigger>
          <TabsTrigger value="bindings">Projekt-Bindings</TabsTrigger>
          <TabsTrigger value="targets">Deploy-Ziele</TabsTrigger>
        </TabsList>

        <TabsContent value="providers" className="space-y-4">
          {loading && !overview ? (
            <div className="flex justify-center p-12"><Loader2 className="h-6 w-6 animate-spin" /></div>
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              {overview?.providers.map((provider) => (
                <Card key={provider.providerKey}>
                  <CardHeader>
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <CardTitle className="text-base">{provider.displayName}</CardTitle>
                        <CardDescription className="font-mono text-xs">{provider.providerKey}</CardDescription>
                      </div>
                      <Badge variant={statusVariant(provider.health.status)}>{HEALTH_LABELS[provider.health.status]}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    <div className="flex flex-wrap gap-2">
                      <Badge variant="outline">{provider.ownership === 'core' ? 'Core' : 'Plugin'}</Badge>
                      {provider.supportedKinds.map((kind) => <Badge key={kind} variant="secondary">{kind}</Badge>)}
                    </div>
                    <p className="text-muted-foreground">{provider.health.summary || 'Noch keine Live-Prüfung durchgeführt.'}</p>
                    <div className="text-xs text-muted-foreground">
                      Zuletzt geprüft: {formatDate(provider.health.checkedAt || null)}
                      {provider.health.details?.accountId ? ` · Konto: ${provider.health.details.accountId}` : ''}
                      {provider.health.details?.secretBinding ? ` · Secret-Binding: ${provider.health.details.secretBinding}` : ''}
                    </div>
                    {provider.inventoryError && <p className="text-xs text-amber-600">Inventar konnte nicht geladen werden.</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void runProviderAction(provider.providerKey, 'check')}>
                        {busy === `check:${provider.providerKey}` ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <PlugZap className="mr-2 h-4 w-4" />}
                        Verbindung prüfen
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void runProviderAction(provider.providerKey, 'recover')}>
                        Zugriff wiederherstellen
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
              {overview?.deployTargetProviders.map((provider) => (
                <Card key={provider.targetKey}>
                  <CardHeader>
                    <CardTitle className="text-base">{provider.displayName}</CardTitle>
                    <CardDescription className="font-mono text-xs">{provider.targetKey}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    <Badge variant="outline">{provider.ownership === 'core' ? 'Core' : 'Plugin'}</Badge>
                    <p className="text-muted-foreground">Deploy-Ziel-Anbieter für kompilierte Projekt-Artefakte.</p>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="bindings" className="space-y-4">
          <Card>
            <CardContent className="flex flex-col gap-3 pt-4 lg:flex-row">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Projekt, Handle oder Ressource…" className="pl-9" />
              </div>
              <Select value={statusFilter} onValueChange={(value) => setStatusFilter(value as 'all' | BindingStatus)}>
                <SelectTrigger className="lg:w-52"><SelectValue placeholder="Status" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Alle Status</SelectItem>
                  {Object.entries(STATUS_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={providerFilter} onValueChange={setProviderFilter}>
                <SelectTrigger className="lg:w-64"><SelectValue placeholder="Anbieter" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Alle Anbieter</SelectItem>
                  {providerOptions.map((key) => <SelectItem key={key} value={key}>{key}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant="outline" onClick={() => void loadBindings()} disabled={loading}>Filtern</Button>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[1100px] text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Workspace</th>
                    <th className="px-4 py-3">Projekt</th>
                    <th className="px-4 py-3">Handle</th>
                    <th className="px-4 py-3">Typ</th>
                    <th className="px-4 py-3">Anbieter</th>
                    <th className="px-4 py-3">Ressource</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Zuletzt geprüft</th>
                    <th className="px-4 py-3">Aktionen</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className="border-b last:border-0">
                      <td className="px-4 py-3 font-mono text-xs">{row.tenantId}</td>
                      <td className="px-4 py-3">{row.projectLabel}</td>
                      <td className="px-4 py-3 font-mono text-xs">{row.handle}</td>
                      <td className="px-4 py-3"><Badge variant="secondary">{row.kind}</Badge></td>
                      <td className="px-4 py-3 font-mono text-xs">{row.providerKey}</td>
                      <td className="px-4 py-3">
                        <div>{row.resourceLabel}</div>
                        {row.externalIdPreview && <div className="font-mono text-xs text-muted-foreground">{row.externalIdPreview}</div>}
                        {row.statusMessage && <div className="text-xs text-muted-foreground">{row.statusMessage}</div>}
                      </td>
                      <td className="px-4 py-3"><Badge variant={statusVariant(row.status)}>{STATUS_LABELS[row.status]}</Badge></td>
                      <td className="px-4 py-3 text-xs">{formatDate(row.lastVerifiedAt ?? row.lastCheckedAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex gap-2">
                          <Button size="sm" variant="outline" disabled={busy !== null || row.status === 'detached'} onClick={() => void verify(row)}>
                            {busy === `verify:${row.id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                            Prüfen
                          </Button>
                          <Button size="sm" variant="ghost" disabled={busy !== null || row.status === 'detached'} onClick={() => { setDetachRow(row); setDetachReason(''); }}>
                            <Unplug className="mr-1 h-4 w-4" /> Trennen
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && !loading && (
                    <tr><td colSpan={9} className="px-4 py-10 text-center text-muted-foreground">Keine Bindings gefunden.</td></tr>
                  )}
                </tbody>
              </table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="targets">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Deploy-Ziele</CardTitle>
              <CardDescription>Konfigurierte Ziele und Verfügbarkeit der zugehörigen Anbieter.</CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <table className="w-full min-w-[900px] text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr><th className="px-4 py-3">Projekt</th><th className="px-4 py-3">Ziel</th><th className="px-4 py-3">Anbieter</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Standard</th><th className="px-4 py-3">Zuletzt deployed</th></tr>
                </thead>
                <tbody>
                  {targets.map((target) => (
                    <tr key={target.id} className="border-b last:border-0">
                      <td className="px-4 py-3">{target.projectLabel}</td>
                      <td className="px-4 py-3">{target.targetLabel}</td>
                      <td className="px-4 py-3 font-mono text-xs">{target.deployTargetKey}</td>
                      <td className="px-4 py-3">
                        <Badge variant={target.providerRegistered ? 'outline' : 'destructive'}>{target.providerRegistered ? target.status : 'Anbieter fehlt'}</Badge>
                        {target.statusMessage && <div className="mt-1 text-xs text-muted-foreground">{target.statusMessage}</div>}
                      </td>
                      <td className="px-4 py-3">{target.isDefault ? 'Ja' : 'Nein'}</td>
                      <td className="px-4 py-3 text-xs">{formatDate(target.lastDeployedAt)}</td>
                    </tr>
                  ))}
                  {targets.length === 0 && !loading && (
                    <tr><td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">Keine Deploy-Ziele konfiguriert.</td></tr>
                  )}
                </tbody>
              </table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <AlertDialog open={detachRow !== null} onOpenChange={(open) => { if (!open) setDetachRow(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Binding trennen?</AlertDialogTitle>
            <AlertDialogDescription>
              {detachRow?.handle} wird als unveränderlicher historischer Datensatz getrennt. Die externe Ressource und bereits deployed Apps bleiben unverändert. Eine neue Verknüpfung erzeugt einen neuen Datensatz.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <label htmlFor="detach-reason" className="text-sm font-medium">Grund</label>
            <Input id="detach-reason" value={detachReason} onChange={(event) => setDetachReason(event.target.value)} placeholder="z. B. Ressource ersetzt" />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction disabled={detachReason.trim().length === 0 || busy !== null} onClick={(event) => { event.preventDefault(); void detach(); }}>
              Endgültig trennen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default VerwaltungBindings;

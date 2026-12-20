import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Blocks,
  CircleDot,
  CircleSlash,
  Eye,
  Loader2,
  Puzzle,
  Search,
  Waypoints,
} from 'lucide-react';
import { useTheme } from '@/contexts/ThemeContext';
import { usePermissions } from '@/hooks/usePermissions';
import { getCoreHooks, type CoreHookKind, type CoreHookRecord, type CoreHookScope, type CoreHookStatus } from '@/services/coreHooksService';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { toast } from 'sonner';

const scopeMeta: Record<CoreHookScope, { label: { en: string; de: string }; className: string }> = {
  ui: {
    label: { en: 'UI', de: 'UI' },
    className: 'border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-300',
  },
  api: {
    label: { en: 'API', de: 'API' },
    className: 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300',
  },
};

const kindMeta: Record<CoreHookKind, { label: { en: string; de: string } }> = {
  transform: { label: { en: 'Transform', de: 'Transform' } },
  observer: { label: { en: 'Observer', de: 'Beobachter' } },
  slot: { label: { en: 'Slot', de: 'Slot' } },
  action: { label: { en: 'Action', de: 'Aktion' } },
};

const runtimeTierLabels: Record<string, { en: string; de: string }> = {
  build_time: { en: 'Build-time', de: 'Build-Zeit' },
  tier1_slot: { en: 'Tier 1 · Slot', de: 'Tier 1 · Slot' },
  tier1_action: { en: 'Tier 1 · Action', de: 'Tier 1 · Aktion' },
  tier2_bridge: { en: 'Tier 2 · Bridge', de: 'Tier 2 · Bridge' },
};

const statusMeta: Record<CoreHookStatus, { label: { en: string; de: string }; className: string; icon: React.ReactNode }> = {
  wired: {
    label: { en: 'Wired', de: 'Aktiv angebunden' },
    className: 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300',
    icon: <CircleDot className="mr-1 inline h-3 w-3" />,
  },
  unwired: {
    label: { en: 'Not wired', de: 'Nicht angebunden' },
    className: 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300',
    icon: <CircleSlash className="mr-1 inline h-3 w-3" />,
  },
  declared: {
    label: { en: 'Declared', de: 'Deklariert' },
    className: 'border-slate-300 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300',
    icon: <Eye className="mr-1 inline h-3 w-3" />,
  },
};

function HookTargetRow({ hook, language }: { hook: CoreHookRecord; language: 'en' | 'de' }) {
  const scope = scopeMeta[hook.scope];
  const kind = kindMeta[hook.kind];
  const status = statusMeta[hook.status];

  return (
    <AccordionItem value={hook.target} className="rounded-2xl border border-slate-200 bg-white px-5 dark:border-slate-800 dark:bg-slate-950/60">
      <AccordionTrigger className="py-5 hover:no-underline">
        <div className="flex w-full flex-col gap-3 text-left md:flex-row md:items-center md:justify-between md:gap-6">
          <div className="flex items-start gap-3">
            <Puzzle className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
            <div className="space-y-1">
              <div className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{hook.target}</div>
              <div className="text-sm text-slate-600 dark:text-slate-300">{hook.description}</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="border-slate-300 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-300">
              {hook.provider === 'core' ? (language === 'de' ? 'Kern' : 'Core') : hook.provider}
            </Badge>
            <Badge variant="outline" className={scope.className}>{scope.label[language]}</Badge>
            <Badge variant="outline">{kind.label[language]}</Badge>
            {hook.runtimeTiers.filter((tier) => tier !== 'build_time').map((tier) => (
              <Badge key={tier} variant="outline" className="border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300">
                {runtimeTierLabels[tier]?.[language] ?? tier}
              </Badge>
            ))}
            <Badge variant="outline" className={status.className}>{status.icon}{status.label[language]}</Badge>
          </div>
        </div>
      </AccordionTrigger>
      <AccordionContent className="pb-5">
        <div className="grid gap-4 lg:grid-cols-2">
          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{language === 'de' ? 'Dispatch-Punkt' : 'Dispatch Point'}</CardTitle>
              <CardDescription>{language === 'de' ? 'Wo der Core den Hook aufruft' : 'Where the core invokes the hook'}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
              <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{hook.dispatchPoint}</div>
              <div>
                <div className="text-xs uppercase tracking-wide text-slate-500">
                  {language === 'de' ? 'Definiert in' : 'Defined in'}
                </div>
                <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{hook.sourceFile}</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-wide text-slate-500">
                  {language === 'de' ? 'Vertrag' : 'Contract'}
                </div>
                <div className="text-xs text-slate-900 dark:text-slate-100">
                  v{hook.contractVersion}
                  {hook.contractSchema ? (language === 'de' ? ' · JSON-Schema hinterlegt' : ' · JSON Schema attached') : ''}
                  {hook.requiredEntitlement ? (language === 'de' ? ` · Berechtigung: ${hook.requiredEntitlement}` : ` · Entitlement: ${hook.requiredEntitlement}`) : ''}
                  {hook.deprecatedSince ? (language === 'de' ? ` · Veraltet seit ${hook.deprecatedSince}` : ` · Deprecated since ${hook.deprecatedSince}`) : ''}
                </div>
              </div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{language === 'de' ? 'Kontext' : 'Context'}</CardTitle>
              <CardDescription>{language === 'de' ? 'Kontextobjekt für Plugin-Handler' : 'Context object handed to plugin handlers'}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
              {hook.contextType ? (
                <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{hook.contextType}</div>
              ) : (
                <div className="text-xs italic text-slate-500">
                  {language === 'de' ? 'Noch nicht definiert — der Dispatch-Punkt existiert noch nicht.' : 'Not yet defined — the dispatch point does not exist yet.'}
                </div>
              )}
              <div>
                <div className="text-xs uppercase tracking-wide text-slate-500">
                  {language === 'de' ? 'Letzte Synchronisation' : 'Last synchronized'}
                </div>
                <div className="text-xs text-slate-900 dark:text-slate-100">
                  {new Date(hook.updatedAt).toLocaleString(language === 'de' ? 'de-DE' : 'en-US')}
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

const VerwaltungUiHooks: React.FC = () => {
  const navigate = useNavigate();
  const { language } = useTheme();
  const permissions = usePermissions();
  const isSuperAdmin = permissions.userRoles.includes('super-admin');

  const [hooks, setHooks] = useState<CoreHookRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | CoreHookScope>('all');

  useEffect(() => {
    if (!isSuperAdmin) {
      navigate('/admin');
      return;
    }
  }, [isSuperAdmin, navigate]);

  useEffect(() => {
    if (!isSuperAdmin) return;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      try {
        const records = await getCoreHooks();
        if (!cancelled) setHooks(records);
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : (language === 'de' ? 'Hook-Registry konnte nicht geladen werden.' : 'Failed to load the hook registry.'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [isSuperAdmin, language]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hooks.filter((hook) => {
      if (scopeFilter !== 'all' && hook.scope !== scopeFilter) return false;
      if (!q) return true;
      return [
        hook.target,
        hook.description,
        hook.dispatchPoint,
        hook.contextType ?? '',
        hook.sourceFile,
        hook.status,
        hook.kind,
      ].some((field) => field.toLowerCase().includes(q));
    });
  }, [hooks, query, scopeFilter]);

  const counts = useMemo(() => ({
    all: hooks.length,
    ui: hooks.filter((h) => h.scope === 'ui').length,
    api: hooks.filter((h) => h.scope === 'api').length,
    wired: hooks.filter((h) => h.status === 'wired').length,
  }), [hooks]);

  if (!isSuperAdmin) return null;

  return (
    <div className="min-h-screen space-y-6 bg-slate-50 p-6 dark:bg-slate-950">
      {/* Header — mirrors /admin/api */}
      <div className="flex flex-col gap-4 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 lg:flex-row lg:items-start lg:justify-between">
        <div className="space-y-4">
          <Button variant="outline" className="w-fit" onClick={() => navigate('/admin')}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            {language === 'de' ? 'Zur Verwaltung' : 'Back to Administration'}
          </Button>
          <div className="flex items-start gap-4">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 via-violet-600 to-slate-900 text-white shadow-lg">
              <Blocks className="h-7 w-7" />
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                {language === 'de' ? 'Hook-Registry' : 'Hook Registry'}
              </h1>
              <p className="max-w-3xl text-sm text-slate-600 dark:text-slate-300">
                {language === 'de'
                  ? 'Zentrale Registry aller Core-Hook-Ziele — der leeren Schnittstellen, die Plugins mit Handlern füllen. Die Registry wird von den annotierten Konstanten im Code backfillt (npm run hooks:sync) und hier nur lesend dargestellt.'
                  : 'Central registry of all core hook targets — the empty interfaces plugins fill with handlers. The registry is backfilled from the annotated constants in the code (npm run hooks:sync) and displayed read-only here.'}
              </p>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm lg:min-w-[16rem]">
          <div className="rounded-2xl border border-slate-200 p-3 dark:border-slate-800">
            <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Ziele' : 'Targets'}</div>
            <div className="text-xl font-semibold text-slate-900 dark:text-slate-100">{counts.all}</div>
          </div>
          <div className="rounded-2xl border border-slate-200 p-3 dark:border-slate-800">
            <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Angebunden' : 'Wired'}</div>
            <div className="text-xl font-semibold text-slate-900 dark:text-slate-100">{counts.wired}</div>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={scopeFilter} onValueChange={(value) => setScopeFilter(value as 'all' | CoreHookScope)}>
          <TabsList>
            <TabsTrigger value="all">
              {language === 'de' ? 'Alle' : 'All'} ({counts.all})
            </TabsTrigger>
            <TabsTrigger value="ui">UI ({counts.ui})</TabsTrigger>
            <TabsTrigger value="api">API ({counts.api})</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={language === 'de' ? 'Ziel, Kontext, Dispatch…' : 'Target, context, dispatch…'}
            className="pl-9"
          />
        </div>
      </div>

      {/* Targets */}
      {loading ? (
        <div className="flex items-center justify-center gap-3 rounded-3xl border border-slate-200 bg-white p-12 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900">
          <Loader2 className="h-5 w-5 animate-spin" />
          {language === 'de' ? 'Registry wird geladen…' : 'Loading registry…'}
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex items-center justify-center gap-3 rounded-3xl border border-slate-200 bg-white p-12 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900">
          <Waypoints className="h-5 w-5" />
          {language === 'de' ? 'Keine Hook-Ziele gefunden.' : 'No hook targets found.'}
        </div>
      ) : (
        <Accordion type="single" collapsible className="space-y-3">
          {filtered.map((hook) => (
            <HookTargetRow key={hook.target} hook={hook} language={language} />
          ))}
        </Accordion>
      )}
    </div>
  );
};

export default VerwaltungUiHooks;

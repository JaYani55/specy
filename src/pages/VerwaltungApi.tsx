import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Braces,
  Check,
  Copy,
  Database,
  Eye,
  FileJson,
  KeyRound,
  Loader2,
  Plus,
  Search,
  Shield,
  Trash2,
  Waypoints,
} from 'lucide-react';
import { useTheme } from '@/contexts/ThemeContext';
import { usePermissions } from '@/hooks/usePermissions';
import { buildLoggingEndpointKey, getAgentLoggerEndpoints, getApiCatalog, getApiTags, type ApiEndpointDefinition } from '@/lib/apiCatalog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { getLoggingConfigSettings, updateLoggingConfigSettings } from '@/services/connectionsService';
import {
  type ApiTokenRecord,
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from '@/services/apiTokensService';
import {
  type PublishSurface,
  type PublishTokenRecord,
  createPublishToken,
  listPublishTokens,
  revokePublishToken,
} from '@/services/publishTokensService';
import { toast } from 'sonner';

const methodClasses: Record<ApiEndpointDefinition['method'], string> = {
  GET: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  POST: 'bg-sky-100 text-sky-800 border-sky-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800',
  PUT: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  PATCH: 'bg-violet-100 text-violet-800 border-violet-300 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-800',
  DELETE: 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
};

const authLabels: Record<ApiEndpointDefinition['auth'], { en: string; de: string; className: string }> = {
  public: {
    en: 'Public',
    de: 'Öffentlich',
    className: 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300',
  },
  'bearer-optional': {
    en: 'Bearer Optional',
    de: 'Bearer optional',
    className: 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300',
  },
  'bearer-required': {
    en: 'Bearer Required',
    de: 'Bearer erforderlich',
    className: 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300',
  },
  'worker-secret': {
    en: 'Worker Secret Context',
    de: 'Worker-Secret-Kontext',
    className: 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300',
  },
};

function CodeBlock({ content }: { content: string }) {
  return (
    <pre className="overflow-x-auto rounded-xl border border-slate-200 bg-slate-950 p-4 text-xs text-slate-100 dark:border-slate-800">
      <code>{content}</code>
    </pre>
  );
}

function EndpointOperation({ endpoint, language, baseUrl }: { endpoint: ApiEndpointDefinition; language: 'en' | 'de'; baseUrl: string }) {
  const auth = authLabels[endpoint.auth];

  return (
    <AccordionItem value={endpoint.id} className="rounded-2xl border border-slate-200 bg-white px-5 dark:border-slate-800 dark:bg-slate-950/60">
      <AccordionTrigger className="py-5 hover:no-underline">
        <div className="flex w-full flex-col gap-3 text-left md:flex-row md:items-center md:justify-between md:gap-6">
          <div className="flex items-start gap-3">
            <Badge variant="outline" className={methodClasses[endpoint.method]}>
              {endpoint.method}
            </Badge>
            <div className="space-y-1">
              <div className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{endpoint.path}</div>
              <div className="text-sm font-medium text-slate-900 dark:text-slate-100">{endpoint.summary}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">{endpoint.description}</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={auth.className}>{auth[language]}</Badge>
            <Badge variant="secondary">{endpoint.tag}</Badge>
            <Badge variant="outline">{endpoint.logging}</Badge>
          </div>
        </div>
      </AccordionTrigger>
      <AccordionContent className="pb-5">
        <div className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="border-slate-200 dark:border-slate-800 lg:col-span-2">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{language === 'de' ? 'Operation' : 'Operation'}</CardTitle>
                <CardDescription>{language === 'de' ? 'Technische Zusammenfassung der Route' : 'Technical route summary'}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <div className="text-xs uppercase tracking-wide text-slate-500">Base URL</div>
                    <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{baseUrl}</div>
                  </div>
                  <div>
                    <div className="text-xs uppercase tracking-wide text-slate-500">Mounted At</div>
                    <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{endpoint.mountsAt}</div>
                  </div>
                  <div>
                    <div className="text-xs uppercase tracking-wide text-slate-500">Handler</div>
                    <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{endpoint.sourceFile}</div>
                  </div>
                  <div>
                    <div className="text-xs uppercase tracking-wide text-slate-500">Logging</div>
                    <div className="text-xs text-slate-900 dark:text-slate-100">{endpoint.logging}</div>
                  </div>
                </div>
                {endpoint.tables && endpoint.tables.length > 0 ? (
                  <div>
                    <div className="mb-2 text-xs uppercase tracking-wide text-slate-500">Tables / Backing Stores</div>
                    <div className="flex flex-wrap gap-2">
                      {endpoint.tables.map((table) => (
                        <Badge key={table} variant="outline" className="font-mono text-xs">{table}</Badge>
                      ))}
                    </div>
                  </div>
                ) : null}
                {endpoint.sideEffects && endpoint.sideEffects.length > 0 ? (
                  <div>
                    <div className="mb-2 text-xs uppercase tracking-wide text-slate-500">Side Effects</div>
                    <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-300">
                      {endpoint.sideEffects.map((effect) => (
                        <li key={effect}>• {effect}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {endpoint.notes && endpoint.notes.length > 0 ? (
                  <div>
                    <div className="mb-2 text-xs uppercase tracking-wide text-slate-500">Notes</div>
                    <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-300">
                      {endpoint.notes.map((note) => (
                        <li key={note}>• {note}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </CardContent>
            </Card>

            <Card className="border-slate-200 dark:border-slate-800">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{language === 'de' ? 'Aufruf' : 'Invocation'}</CardTitle>
                <CardDescription>{language === 'de' ? 'Schneller Überblick für Operators und Agenten' : 'Quick view for operators and agents'}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <div>
                  <div className="text-xs uppercase tracking-wide text-slate-500">Method</div>
                  <div className="mt-1"><Badge variant="outline" className={methodClasses[endpoint.method]}>{endpoint.method}</Badge></div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wide text-slate-500">Path</div>
                  <div className="mt-1 font-mono text-xs text-slate-900 dark:text-slate-100">{endpoint.path}</div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wide text-slate-500">Auth Model</div>
                  <div className="mt-1"><Badge variant="outline" className={auth.className}>{auth[language]}</Badge></div>
                </div>
                <div>
                  <div className="text-xs uppercase tracking-wide text-slate-500">Observed By</div>
                  <div className="mt-1 text-xs text-slate-700 dark:text-slate-300">{endpoint.logging === 'agentLogger' ? 'agentLogger middleware' : endpoint.logging === 'internal' ? 'route-managed operational path' : 'not logged by middleware'}</div>
                </div>
              </CardContent>
            </Card>
          </div>

          {endpoint.parameters && endpoint.parameters.length > 0 ? (
            <Card className="border-slate-200 dark:border-slate-800">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{language === 'de' ? 'Parameter' : 'Parameters'}</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid gap-3">
                  {endpoint.parameters.map((parameter) => (
                    <div key={`${endpoint.id}-${parameter.in}-${parameter.name}`} className="grid gap-2 rounded-xl border border-slate-200 p-3 text-sm dark:border-slate-800 md:grid-cols-[110px_180px_1fr]">
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{parameter.in}</div>
                      <div className="font-mono text-xs text-slate-900 dark:text-slate-100">{parameter.name} {parameter.required ? '*' : ''}</div>
                      <div className="text-xs text-slate-600 dark:text-slate-300">{parameter.type} · {parameter.description}</div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          ) : null}

          {endpoint.requestExample ? (
            <Card className="border-slate-200 dark:border-slate-800">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{language === 'de' ? 'Request Body Beispiel' : 'Request Body Example'}</CardTitle>
              </CardHeader>
              <CardContent>
                <CodeBlock content={endpoint.requestExample} />
              </CardContent>
            </Card>
          ) : null}

          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{language === 'de' ? 'Responses' : 'Responses'}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {endpoint.responseExamples.map((response) => (
                <div key={`${endpoint.id}-${response.status}`} className="space-y-2 rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline">{response.status}</Badge>
                    <span className="text-sm text-slate-700 dark:text-slate-200">{response.description}</span>
                  </div>
                  {response.example ? <CodeBlock content={response.example} /> : null}
                </div>
              ))}
            </CardContent>
          </Card>
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

const VerwaltungApi: React.FC = () => {
  const navigate = useNavigate();
  const permissions = usePermissions();
  const { language } = useTheme();
  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState('all');
  const [selectedLogKeys, setSelectedLogKeys] = useState<string[]>([]);
  const [loggingLoading, setLoggingLoading] = useState(true);
  const [loggingSaving, setLoggingSaving] = useState(false);

  // API tokens (PATs)
  const [apiTokens, setApiTokens] = useState<ApiTokenRecord[]>([]);
  const [tokensLoading, setTokensLoading] = useState(true);
  const [tokenSaving, setTokenSaving] = useState(false);
  const [tokenFormOpen, setTokenFormOpen] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenExpiry, setTokenExpiry] = useState('');
  const [revealedToken, setRevealedToken] = useState<{ raw: string; record: ApiTokenRecord } | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [tokenPendingRevoke, setTokenPendingRevoke] = useState<ApiTokenRecord | null>(null);
  // Publish tokens (frontend publish tokens — opt-in bearer gating)
  const [publishTokenList, setPublishTokenList] = useState<PublishTokenRecord[]>([]);
  const [publishTokensLoading, setPublishTokensLoading] = useState(true);
  const [publishTokenSaving, setPublishTokenSaving] = useState(false);
  const [publishTokenFormOpen, setPublishTokenFormOpen] = useState(false);
  const [publishTokenLabel, setPublishTokenLabel] = useState('');
  const [publishTokenSurfaces, setPublishTokenSurfaces] = useState<PublishSurface[]>([]);
  const [publishTokenExpiry, setPublishTokenExpiry] = useState('');
  const [revealedPublishToken, setRevealedPublishToken] = useState<{ raw: string; record: PublishTokenRecord } | null>(null);
  const [publishTokenCopied, setPublishTokenCopied] = useState(false);
  const [publishTokenPendingRevoke, setPublishTokenPendingRevoke] = useState<PublishTokenRecord | null>(null);
  // Super-admin PAT guardrails (hard tenancy): mandatory expiry + audience pin
  const [tokenAudiences, setTokenAudiences] = useState<string[]>([]);

  const canManageLogging = permissions.canManageLogging;
  const isSuperAdmin = permissions.userRoles.includes('super-admin');

  const apiCatalog = useMemo(() => getApiCatalog(permissions.userRoles), [permissions.userRoles]);
  const apiTags = useMemo(() => getApiTags(permissions.userRoles), [permissions.userRoles]);

  const loggableEndpoints = useMemo(() => getAgentLoggerEndpoints(permissions.userRoles), [permissions.userRoles]);
  const allLoggableKeys = useMemo(
    () => loggableEndpoints.map((endpoint) => buildLoggingEndpointKey(endpoint)),
    [loggableEndpoints],
  );

  useEffect(() => {
    let cancelled = false;

    const loadApiTokens = async () => {
      setTokensLoading(true);
      try {
        const tokens = await listApiTokens();
        if (!cancelled) setApiTokens(tokens);
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : 'Failed to load API tokens');
        }
      } finally {
        if (!cancelled) setTokensLoading(false);
      }
    };

    void loadApiTokens();

    const loadPublishTokens = async () => {
      try {
        const tokens = await listPublishTokens();
        if (!cancelled) setPublishTokenList(tokens);
      } catch {
        // Publish tokens require a workspace membership — the page stays usable.
      } finally {
        if (!cancelled) setPublishTokensLoading(false);
      }
    };
    void loadPublishTokens();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadLoggingConfig = async () => {
      setLoggingLoading(true);
      try {
        const logging = await getLoggingConfigSettings();
        if (cancelled) return;

        const validKeys = new Set(allLoggableKeys);
        const nextKeys = logging.mode === 'all'
          ? allLoggableKeys
          : logging.enabledEndpointKeys.filter((entry) => validKeys.has(entry));
        setSelectedLogKeys(nextKeys);
      } catch (error) {
        if (!cancelled) {
          setSelectedLogKeys(allLoggableKeys);
          toast.error(error instanceof Error ? error.message : 'Failed to load logging settings');
        }
      } finally {
        if (!cancelled) {
          setLoggingLoading(false);
        }
      }
    };

    void loadLoggingConfig();

    return () => {
      cancelled = true;
    };
  }, [allLoggableKeys]);

  const baseUrl = typeof window !== 'undefined' ? window.location.origin : 'https://cms.example.com';

  const counts = useMemo(() => {
    const mutable = apiCatalog.filter((endpoint) => endpoint.method !== 'GET').length;
    const authProtected = apiCatalog.filter((endpoint) => endpoint.auth !== 'public').length;
    const logged = loggingLoading ? allLoggableKeys.length : selectedLogKeys.length;
    return {
      total: apiCatalog.length,
      mutable,
      authProtected,
      logged,
    };
  }, [allLoggableKeys.length, apiCatalog, loggingLoading, selectedLogKeys.length]);

  const selectedLogKeySet = useMemo(() => new Set(selectedLogKeys), [selectedLogKeys]);

  const toggleLogKey = (endpointKey: string, checked: boolean) => {
    setSelectedLogKeys((current) => {
      if (checked) {
        return current.includes(endpointKey) ? current : [...current, endpointKey];
      }

      return current.filter((entry) => entry !== endpointKey);
    });
  };

  const saveLoggingConfig = async () => {
    setLoggingSaving(true);
    try {
      const isAllSelected = selectedLogKeys.length === allLoggableKeys.length;
      const saved = await updateLoggingConfigSettings({
        mode: isAllSelected ? 'all' : 'custom',
        enabledEndpointKeys: selectedLogKeys,
      });

      setSelectedLogKeys(saved.mode === 'all' ? allLoggableKeys : saved.enabledEndpointKeys);
      toast.success(language === 'de' ? 'Logging-Einstellungen gespeichert' : 'Logging settings saved');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to save logging settings');
    } finally {
      setLoggingSaving(false);
    }
  };

  const submitNewToken = async () => {
    if (!tokenName.trim()) {
      toast.error(language === 'de' ? 'Bitte einen Namen angeben.' : 'Please provide a name.');
      return;
    }
    if (isSuperAdmin && (!tokenExpiry || tokenAudiences.length === 0)) {
      toast.error(language === 'de'
        ? 'Super-Admin-Tokens erfordern ein Ablaufdatum und mindestens eine Audience.'
        : 'Super-admin tokens require an expiry date and at least one audience.');
      return;
    }
    setTokenSaving(true);
    try {
      const created = await createApiToken({
        name: tokenName.trim(),
        expires_at: tokenExpiry ? new Date(tokenExpiry).toISOString() : null,
        allowed_aud: isSuperAdmin ? tokenAudiences : undefined,
      });
      setApiTokens((current) => [created.token_record, ...current]);
      setRevealedToken({ raw: created.token, record: created.token_record });
      setTokenCopied(false);
      setTokenFormOpen(false);
      setTokenName('');
      setTokenExpiry('');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to create API token');
    } finally {
      setTokenSaving(false);
    }
  };

  const loadPublishTokens = async () => {
    setPublishTokensLoading(true);
    try {
      const tokens = await listPublishTokens();
      setPublishTokenList(tokens);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Publish-Tokens konnten nicht geladen werden');
    } finally {
      setPublishTokensLoading(false);
    }
  };

  const submitNewPublishToken = async () => {
    if (!publishTokenLabel.trim()) {
      toast.error(language === 'de' ? 'Bitte einen Bezeichner angeben.' : 'Please provide a label.');
      return;
    }
    if (publishTokenSurfaces.length === 0) {
      toast.error(language === 'de' ? 'Bitte mindestens eine Oberfläche wählen.' : 'Please select at least one surface.');
      return;
    }
    setPublishTokenSaving(true);
    try {
      const created = await createPublishToken({
        label: publishTokenLabel.trim(),
        surfaces: publishTokenSurfaces,
        expires_at: publishTokenExpiry ? new Date(publishTokenExpiry).toISOString() : null,
      });
      setPublishTokenList((current) => [created.token_record, ...current]);
      setRevealedPublishToken({ raw: created.token, record: created.token_record });
      setPublishTokenCopied(false);
      setPublishTokenFormOpen(false);
      setPublishTokenLabel('');
      setPublishTokenSurfaces([]);
      setPublishTokenExpiry('');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Publish-Token konnte nicht erstellt werden');
    } finally {
      setPublishTokenSaving(false);
    }
  };

  const confirmRevokePublishToken = async () => {
    if (!publishTokenPendingRevoke) return;
    try {
      await revokePublishToken(publishTokenPendingRevoke.id);
      setPublishTokenList((current) => current.map((entry) =>
        entry.id === publishTokenPendingRevoke.id ? { ...entry, revoked_at: new Date().toISOString() } : entry,
      ));
      toast.success(language === 'de' ? 'Publish-Token widerrufen' : 'Publish token revoked');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Publish-Token konnte nicht widerrufen werden');
    } finally {
      setPublishTokenPendingRevoke(null);
    }
  };

  const copyRevealedPublishToken = async () => {
    if (!revealedPublishToken) return;
    try {
      await navigator.clipboard.writeText(revealedPublishToken.raw);
      setPublishTokenCopied(true);
    } catch {
      toast.error(language === 'de' ? 'Kopieren fehlgeschlagen.' : 'Copy failed.');
    }
  };

  const confirmRevokeToken = async () => {
    if (!tokenPendingRevoke) return;
    try {
      await revokeApiToken(tokenPendingRevoke.id);
      setApiTokens((current) => current.map((entry) =>
        entry.id === tokenPendingRevoke.id ? { ...entry, revoked_at: new Date().toISOString() } : entry,
      ));
      toast.success(language === 'de' ? 'Token widerrufen' : 'Token revoked');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to revoke API token');
    } finally {
      setTokenPendingRevoke(null);
    }
  };

  const copyRevealedToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken.raw);
      setTokenCopied(true);
      setTimeout(() => setTokenCopied(false), 2000);
    } catch {
      toast.error(language === 'de' ? 'Kopieren fehlgeschlagen.' : 'Copy failed.');
    }
  };

  const reloadLoggingConfig = async () => {
    setLoggingLoading(true);
    try {
      const logging = await getLoggingConfigSettings();
      const validKeys = new Set(allLoggableKeys);
      setSelectedLogKeys(
        logging.mode === 'all'
          ? allLoggableKeys
          : logging.enabledEndpointKeys.filter((entry) => validKeys.has(entry)),
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to reload logging settings');
    } finally {
      setLoggingLoading(false);
    }
  };

  const filteredEndpoints = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return apiCatalog.filter((endpoint) => {
      const matchesTag = activeTag === 'all' || endpoint.tag === activeTag;
      if (!matchesTag) return false;
      if (!normalizedQuery) return true;
      const haystack = [
        endpoint.path,
        endpoint.summary,
        endpoint.description,
        endpoint.sourceFile,
        endpoint.tag,
        endpoint.method,
        ...(endpoint.tables ?? []),
      ].join(' ').toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [activeTag, apiCatalog, query]);

  const grouped = useMemo(() => {
    return apiTags.reduce<Record<string, ApiEndpointDefinition[]>>((accumulator, tag) => {
      accumulator[tag] = filteredEndpoints.filter((endpoint) => endpoint.tag === tag);
      return accumulator;
    }, {});
  }, [apiTags, filteredEndpoints]);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="mx-auto max-w-7xl space-y-8 px-4 py-8 sm:px-6 lg:px-8">
        <div className="flex flex-col gap-4 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-4">
            <Button variant="outline" className="w-fit" onClick={() => navigate('/admin')}>
              <ArrowLeft className="mr-2 h-4 w-4" />
              {language === 'de' ? 'Zur Verwaltung' : 'Back to Administration'}
            </Button>
            <div className="flex items-start gap-4">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-cyan-500 via-sky-600 to-slate-900 text-white shadow-lg">
                <Waypoints className="h-7 w-7" />
              </div>
              <div className="space-y-2">
                <h1 className="text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                  {language === 'de' ? 'API Administration' : 'API Administration'}
                </h1>
                <p className="max-w-3xl text-sm text-slate-600 dark:text-slate-300">
                  {language === 'de'
                    ? 'Swagger-artige Betriebsansicht der Worker-API. Die Oberfläche dokumentiert Methoden, Authentifizierungsmodell, Logging-Verhalten, Speicherzugriffe und Beispiel-Payloads für die beobachtbare API-Schicht.'
                    : 'Swagger-style operational view of the worker API. This screen documents methods, auth model, logging behavior, storage touchpoints, and payload examples for the observable API layer.'}
                </p>
                <div className="font-mono text-xs text-slate-500 dark:text-slate-400">Base URL: {baseUrl}</div>
              </div>
            </div>
          </div>

          <Card className="min-w-[260px] border-slate-200 bg-slate-50/80 dark:border-slate-800 dark:bg-slate-950/70">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">{language === 'de' ? 'Observability Hinweise' : 'Observability Notes'}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
              <div>• {language === 'de' ? 'Die meisten /api und /mcp Aufrufe laufen durch agentLogger.' : 'Most /api and /mcp calls pass through agentLogger.'}</div>
              <div>• {language === 'de' ? 'MCP-Einträge zeigen Tool-Name, verifiziertes Konto und effektiven Tool-Status getrennt vom HTTP-Transportstatus.' : 'MCP entries show tool name, verified account, and effective tool status separately from HTTP transport status.'}</div>
              <div>• {language === 'de' ? 'Die Log-Routen sind bewusst separat montiert, um rekursive Logerzeugung zu vermeiden.' : 'The log routes are mounted separately to avoid recursive log generation.'}</div>
              <div>• {language === 'de' ? 'Secrets-Endpunkte sind operator-orientiert und hängen von Worker-Konfiguration statt Browser-Auth ab.' : 'Secrets endpoints are operator-facing and depend on worker configuration rather than browser auth.'}</div>
            </CardContent>
          </Card>
        </div>

        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <Card className="border-slate-200 dark:border-slate-800">
            <CardContent className="flex items-center gap-4 p-5">
              <div className="rounded-2xl bg-slate-100 p-3 dark:bg-slate-800"><Braces className="h-5 w-5" /></div>
              <div>
                <div className="text-2xl font-semibold text-slate-900 dark:text-slate-100">{counts.total}</div>
                <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Dokumentierte Endpunkte' : 'Documented Endpoints'}</div>
              </div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardContent className="flex items-center gap-4 p-5">
              <div className="rounded-2xl bg-sky-100 p-3 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300"><Activity className="h-5 w-5" /></div>
              <div>
                <div className="text-2xl font-semibold text-slate-900 dark:text-slate-100">{counts.logged}</div>
                <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Beobachtete Operationen' : 'Observed Operations'}</div>
              </div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardContent className="flex items-center gap-4 p-5">
              <div className="rounded-2xl bg-amber-100 p-3 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"><Shield className="h-5 w-5" /></div>
              <div>
                <div className="text-2xl font-semibold text-slate-900 dark:text-slate-100">{counts.authProtected}</div>
                <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Nicht rein öffentlich' : 'Not Purely Public'}</div>
              </div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardContent className="flex items-center gap-4 p-5">
              <div className="rounded-2xl bg-rose-100 p-3 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"><Database className="h-5 w-5" /></div>
              <div>
                <div className="text-2xl font-semibold text-slate-900 dark:text-slate-100">{counts.mutable}</div>
                <div className="text-xs uppercase tracking-wide text-slate-500">{language === 'de' ? 'Mutierende Operationen' : 'Mutating Operations'}</div>
              </div>
            </CardContent>
          </Card>
        </div>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5" /> {language === 'de' ? 'API-Token (PAT) Verwaltung' : 'API Token (PAT) Management'}</CardTitle>
                <CardDescription>
                  {language === 'de'
                    ? 'Selbst erstellte Zugangstokens für externe Automatisierungen (z. B. n8n). Ein Token agiert mit den eigenen Berechtigungen im zugehörigen Arbeitsbereich und kann jederzeit widerrufen werden. Super-Admin-Tokens erfordern Ablaufdatum und Audience-Auswahl.'
                    : 'Self-created access tokens for external automations (e.g. n8n). A token acts with your own permissions inside your workspace and can be revoked at any time. Super-admin tokens require an expiry date and audience selection.'}
                </CardDescription>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setTokenFormOpen(true)}>
                  <Plus className="mr-2 h-4 w-4" />
                  {language === 'de' ? 'Token erstellen' : 'Create token'}
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {tokensLoading ? (
              <div className="flex items-center gap-2 rounded-2xl border border-dashed border-slate-300 p-6 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                {language === 'de' ? 'Lade API-Tokens ...' : 'Loading API tokens ...'}
              </div>
            ) : apiTokens.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                {language === 'de' ? 'Noch keine API-Tokens vorhanden.' : 'No API tokens yet.'}
              </div>
            ) : (
              <div className="space-y-3">
                {apiTokens.map((entry) => {
                  const isRevoked = Boolean(entry.revoked_at);
                  const isExpired = Boolean(entry.expires_at && new Date(entry.expires_at).getTime() <= Date.now());
                  const active = !isRevoked && !isExpired;
                  return (
                    <div key={entry.id} className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-950/40">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-slate-900 dark:text-slate-100">{entry.name}</span>
                          <Badge variant="outline" className="font-mono text-xs">{entry.prefix}••••••••</Badge>
                          {active && <Badge variant="secondary">{language === 'de' ? 'Aktiv' : 'Active'}</Badge>}
                          {isRevoked && <Badge variant="outline" className="border-rose-300 text-rose-700 dark:border-rose-800 dark:text-rose-300">{language === 'de' ? 'Widerrufen' : 'Revoked'}</Badge>}
                          {isExpired && <Badge variant="outline" className="border-amber-300 text-amber-700 dark:border-amber-800 dark:text-amber-300">{language === 'de' ? 'Abgelaufen' : 'Expired'}</Badge>}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                          <span>{language === 'de' ? 'Erstellt' : 'Created'}: {new Date(entry.created_at).toLocaleString(language === 'de' ? 'de-DE' : 'en-US')}</span>
                          <span>{language === 'de' ? 'Letzte Nutzung' : 'Last used'}: {entry.last_used_at ? new Date(entry.last_used_at).toLocaleString(language === 'de' ? 'de-DE' : 'en-US') : '—'}</span>
                          <span>{language === 'de' ? 'Läuft ab' : 'Expires'}: {entry.expires_at ? new Date(entry.expires_at).toLocaleDateString(language === 'de' ? 'de-DE' : 'en-US') : language === 'de' ? 'nie' : 'never'}</span>
                        </div>
                      </div>
                      <div className="shrink-0">
                        <Button
                          variant="outline"
                          size="sm"
                          className="border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/40"
                          disabled={isRevoked}
                          onClick={() => setTokenPendingRevoke(entry)}
                        >
                          <Trash2 className="mr-2 h-4 w-4" />
                          {language === 'de' ? 'Widerrufen' : 'Revoke'}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-4">
            <CardTitle>{language === 'de' ? 'Katalog filtern' : 'Filter Catalog'}</CardTitle>
            <CardDescription>{language === 'de' ? 'Suche nach Pfad, Handler, Tag, Tabelle oder Methode.' : 'Search by path, handler, tag, table, or method.'}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input value={query} onChange={(event) => setQuery(event.target.value)} className="pl-9" placeholder={language === 'de' ? 'z. B. /api/forms, agent_logs, secrets ...' : 'e.g. /api/forms, agent_logs, secrets ...'} />
            </div>
            <Separator />
            <Tabs value={activeTag} onValueChange={setActiveTag}>
              <TabsList className="flex h-auto flex-wrap justify-start gap-2 bg-transparent p-0">
                <TabsTrigger value="all">{language === 'de' ? 'Alle' : 'All'}</TabsTrigger>
                {apiTags.map((tag) => (
                  <TabsTrigger key={tag} value={tag}>{tag}</TabsTrigger>
                ))}
              </TabsList>
              <TabsContent value={activeTag} className="mt-6 space-y-6">
                {activeTag === 'all' ? (
                  apiTags.map((tag) => (
                    grouped[tag]?.length ? (
                      <section key={tag} className="space-y-4">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{tag}</h2>
                            <p className="text-sm text-slate-500 dark:text-slate-400">{grouped[tag].length} {language === 'de' ? 'Operationen' : 'operations'}</p>
                          </div>
                          <Badge variant="secondary">{grouped[tag].length}</Badge>
                        </div>
                        <Accordion type="multiple" className="space-y-3">
                          {grouped[tag].map((endpoint) => (
                            <EndpointOperation key={endpoint.id} endpoint={endpoint} language={language} baseUrl={baseUrl} />
                          ))}
                        </Accordion>
                      </section>
                    ) : null
                  ))
                ) : grouped[activeTag]?.length ? (
                  <Accordion type="multiple" className="space-y-3">
                    {grouped[activeTag].map((endpoint) => (
                      <EndpointOperation key={endpoint.id} endpoint={endpoint} language={language} baseUrl={baseUrl} />
                    ))}
                  </Accordion>
                ) : (
                  <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                    {language === 'de' ? 'Keine Endpunkte entsprechen dem aktuellen Filter.' : 'No endpoints match the current filter.'}
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle>{language === 'de' ? 'Verbosity Settings' : 'Verbosity Settings'}</CardTitle>
                <CardDescription>
                  {language === 'de'
                    ? 'Allowlist für agentLogger (Support und Super-Admin). POST /mcp schaltet alle MCP-Methoden und Tools gemeinsam; einzelne Tools werden im Log über operation_name unterschieden.'
                    : 'agentLogger allowlist (support and super-admin). POST /mcp toggles all MCP methods and tools together; individual tools are distinguished in logs by operation_name.'}
                </CardDescription>
              </div>
              {canManageLogging && (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => setSelectedLogKeys(allLoggableKeys)} disabled={loggingLoading || loggingSaving}>
                  {language === 'de' ? 'Alle aktivieren' : 'Enable all'}
                </Button>
                <Button variant="outline" onClick={() => setSelectedLogKeys([])} disabled={loggingLoading || loggingSaving}>
                  {language === 'de' ? 'Alle deaktivieren' : 'Disable all'}
                </Button>
                <Button variant="outline" onClick={reloadLoggingConfig} disabled={loggingLoading || loggingSaving}>
                  {loggingLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {language === 'de' ? 'Neu laden' : 'Reload'}
                </Button>
                <Button onClick={saveLoggingConfig} disabled={loggingLoading || loggingSaving}>
                  {loggingSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {language === 'de' ? 'Speichern' : 'Save'}
                </Button>
              </div>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {!canManageLogging && (
              <div className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {language === 'de'
                    ? 'Hinweis: Die detaillierte Logging-Steuerung ist Teil eines kostenpflichtigen Tarifs. Die aktuelle Einstellung ist nur sichtbar.'
                    : 'Note: detailed logging control is part of a paid tier. The current setting is view-only.'}
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
              <Badge variant="secondary">{selectedLogKeys.length} / {allLoggableKeys.length}</Badge>
              <span>
                {language === 'de'
                  ? 'Secrets- und Log-Endpunkte sind absichtlich ausgeschlossen. Aenderungen werden nach kurzer Middleware-Cache-Zeit wirksam.'
                  : 'Secrets and log-management endpoints are intentionally excluded. Changes become effective after the short middleware cache TTL.'}
              </span>
            </div>

            {loggingLoading ? (
              <div className="flex items-center gap-2 rounded-2xl border border-dashed border-slate-300 p-6 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                {language === 'de' ? 'Lade Logging-Allowlist ...' : 'Loading logging allowlist ...'}
              </div>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {loggableEndpoints.map((endpoint) => {
                  const endpointKey = buildLoggingEndpointKey(endpoint);
                  return (
                    <label
                      key={endpoint.id}
                      htmlFor={`log-endpoint-${endpoint.id}`}
                      className="flex cursor-pointer items-start gap-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-4 transition hover:border-slate-300 hover:bg-white dark:border-slate-800 dark:bg-slate-950/40 dark:hover:border-slate-700"
                    >
                      <Checkbox
                        id={`log-endpoint-${endpoint.id}`}
                        checked={selectedLogKeySet.has(endpointKey)}
                        onCheckedChange={(checked) => toggleLogKey(endpointKey, checked === true)}
                        disabled={!canManageLogging}
                        className="mt-1"
                      />
                      <div className="min-w-0 space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className={methodClasses[endpoint.method]}>
                            {endpoint.method}
                          </Badge>
                          <Badge variant="secondary">{endpoint.tag}</Badge>
                          <span className="font-mono text-xs text-slate-600 dark:text-slate-300">{endpoint.path}</span>
                        </div>
                        <div className="text-sm font-medium text-slate-900 dark:text-slate-100">{endpoint.summary}</div>
                        <p className="text-xs text-slate-500 dark:text-slate-400">{endpoint.description}</p>
                        <Label htmlFor={`log-endpoint-${endpoint.id}`} className="sr-only">{endpoint.summary}</Label>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base"><Eye className="h-4 w-4" /> {language === 'de' ? 'Logging-Sicht' : 'Logging View'}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-slate-600 dark:text-slate-300">
              <div>• {language === 'de' ? 'agentLogger sitzt vor /api/* und /mcp*; MCP-SSE-Ergebnisse werden fuer die Tool-Auswertung mitgelesen.' : 'agentLogger sits in front of /api/* and /mcp*; MCP SSE results are read for tool-level outcomes.'}</div>
              <div>• {language === 'de' ? 'POST /mcp ist ein gemeinsamer Verbosity-Schalter; operation_name unterscheidet die einzelnen Tools.' : 'POST /mcp is one shared verbosity toggle; operation_name distinguishes individual tools.'}</div>
              <div>• {language === 'de' ? 'Die Log-Endpunkte werden vor /api/schemas montiert, damit /api/schemas/logs nicht erneut geloggt wird.' : 'The log endpoints are mounted before /api/schemas so /api/schemas/logs does not recursively re-log itself.'}</div>
              <div>• {language === 'de' ? 'Support und Super-Admins koennen ueber die Verbosity Settings einzelne agentLogger-Endpunkte gezielt ein- oder ausschalten.' : 'Support and super-admins can selectively enable or disable individual agentLogger endpoints through Verbosity Settings.'}</div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base"><KeyRound className="h-4 w-4" /> {language === 'de' ? 'Auth-Sicht' : 'Auth View'}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-slate-600 dark:text-slate-300">
              <div>• {language === 'de' ? 'Form- und Media-Routen interpretieren Authorization: Bearer ... selektiv.' : 'Form and media routes selectively interpret Authorization: Bearer ... .'}</div>
              <div>• {language === 'de' ? 'Secrets-Routen verlassen sich auf Worker-Bindings und CF_API_TOKEN statt Endnutzer-Headern.' : 'Secrets routes rely on worker bindings and CF_API_TOKEN instead of end-user headers.'}</div>
            </CardContent>
          </Card>
          <Card className="border-slate-200 dark:border-slate-800">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base"><FileJson className="h-4 w-4" /> {language === 'de' ? 'Aktueller Plugin-Status' : 'Current Plugin Status'}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-slate-600 dark:text-slate-300">
              <div>• {language === 'de' ? 'api/plugin-routes.ts meldet derzeit keine installierten Plugin-API-Routen.' : 'api/plugin-routes.ts currently reports no installed plugin API routes.'}</div>
              <div>• {language === 'de' ? 'Bei Plugin-Installation muss dieser Katalog erweitert oder dynamisch aus der Registry gespeist werden.' : 'When plugins add APIs, this catalog should be extended or fed dynamically from the registry.'}</div>
            </CardContent>
          </Card>
        </div>

        {/* Create-token dialog */}
        <Dialog open={tokenFormOpen} onOpenChange={setTokenFormOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'API-Token erstellen' : 'Create API token'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Das Token wird nur einmal angezeigt und danach sicher verschluesselt gespeichert. Es agiert mit Ihren eigenen Berechtigungen.'
                  : 'The token is shown once and stored securely afterwards. It acts with your own permissions.'}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="api-token-name">{language === 'de' ? 'Name' : 'Name'}</Label>
                <Input
                  id="api-token-name"
                  value={tokenName}
                  onChange={(event) => setTokenName(event.target.value)}
                  placeholder={language === 'de' ? 'z. B. n8n Produktabgleich' : 'e.g. n8n product sync'}
                  maxLength={100}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="api-token-expiry">{isSuperAdmin
                  ? (language === 'de' ? 'Ablaufdatum (Pflicht)' : 'Expiry date (required)')
                  : (language === 'de' ? 'Ablaufdatum (optional)' : 'Expiry date (optional)')}</Label>
                <Input
                  id="api-token-expiry"
                  type="date"
                  value={tokenExpiry}
                  onChange={(event) => setTokenExpiry(event.target.value)}
                />
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {isSuperAdmin
                    ? (language === 'de' ? 'Super-Admin-Tokens müssen ein Ablaufdatum haben.' : 'Super-admin tokens must expire.')
                    : (language === 'de' ? 'Ohne Datum laeuft das Token nie ab.' : 'Without a date the token never expires.')}
                </p>
              </div>
              {isSuperAdmin && (
                <div className="space-y-2">
                  <Label>{language === 'de' ? 'Audiences (Pflicht)' : 'Audiences (required)'}</Label>
                  {['specy-console', 'specy-mcp', 'specy-objects-do', 'specy-customer-app'].map((aud) => (
                    <div key={aud} className="flex items-center gap-2">
                      <Checkbox
                        id={`pat-aud-${aud}`}
                        checked={tokenAudiences.includes(aud)}
                        onCheckedChange={(checked) => setTokenAudiences((current) =>
                          checked ? [...current, aud] : current.filter((entry) => entry !== aud),
                        )}
                      />
                      <Label htmlFor={`pat-aud-${aud}`} className="font-mono text-xs">{aud}</Label>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setTokenFormOpen(false)} disabled={tokenSaving}>
                  {language === 'de' ? 'Abbrechen' : 'Cancel'}
                </Button>
                <Button onClick={submitNewToken} disabled={tokenSaving || !tokenName.trim()}>
                  {tokenSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {language === 'de' ? 'Erstellen' : 'Create'}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* Publish tokens (frontend publish tokens) */}
        <Card className="border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <CardTitle className="flex items-center gap-2"><KeyRound className="h-5 w-5" /> {language === 'de' ? 'Publish-Tokens Verwaltung' : 'Publish Token Management'}</CardTitle>
                <CardDescription>
                  {language === 'de'
                    ? 'Bearer-Tokens für veröffentlichte Inhalte (Seiten, Objekte, Formulare), wenn deren „Publish-Token erforderlich“-Option aktiviert ist. Das Raw-Token wird nur einmal angezeigt; Widerrufen wirkt sofort.'
                    : 'Bearer tokens for published content (pages, objects, forms) when their publish-token option is enabled. The raw token is shown once; revocation takes effect immediately.'}
                </CardDescription>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setPublishTokenFormOpen(true)}>
                  <Plus className="mr-2 h-4 w-4" />
                  {language === 'de' ? 'Publish-Token erstellen' : 'Create publish token'}
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {publishTokensLoading ? (
              <div className="flex items-center gap-2 rounded-2xl border border-dashed border-slate-300 p-6 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                {language === 'de' ? 'Lade Publish-Tokens ...' : 'Loading publish tokens ...'}
              </div>
            ) : publishTokenList.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                {language === 'de' ? 'Noch keine Publish-Tokens vorhanden.' : 'No publish tokens yet.'}
              </div>
            ) : (
              <div className="space-y-3">
                {publishTokenList.map((entry) => {
                  const isRevoked = Boolean(entry.revoked_at);
                  const isExpired = Boolean(entry.expires_at && new Date(entry.expires_at).getTime() <= Date.now());
                  const active = !isRevoked && !isExpired;
                  return (
                    <div key={entry.id} className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-950/40">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-slate-900 dark:text-slate-100">{entry.label}</span>
                          <Badge variant="outline" className="font-mono text-xs">{entry.prefix}••••••••</Badge>
                          {entry.surfaces.map((surface) => (
                            <Badge key={surface} variant="outline">{surface}</Badge>
                          ))}
                          {active && <Badge variant="secondary">{language === 'de' ? 'Aktiv' : 'Active'}</Badge>}
                          {isRevoked && <Badge variant="outline" className="border-rose-300 text-rose-700 dark:border-rose-800 dark:text-rose-300">{language === 'de' ? 'Widerrufen' : 'Revoked'}</Badge>}
                          {isExpired && <Badge variant="outline" className="border-amber-300 text-amber-700 dark:border-amber-800 dark:text-amber-300">{language === 'de' ? 'Abgelaufen' : 'Expired'}</Badge>}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                          <span>{language === 'de' ? 'Erstellt' : 'Created'}: {new Date(entry.created_at).toLocaleString(language === 'de' ? 'de-DE' : 'en-US')}</span>
                          <span>{language === 'de' ? 'Läuft ab' : 'Expires'}: {entry.expires_at ? new Date(entry.expires_at).toLocaleDateString(language === 'de' ? 'de-DE' : 'en-US') : language === 'de' ? 'nie' : 'never'}</span>
                        </div>
                      </div>
                      <div className="shrink-0">
                        <Button
                          variant="outline"
                          size="sm"
                          className="border-rose-300 text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/40"
                          disabled={isRevoked}
                          onClick={() => setPublishTokenPendingRevoke(entry)}
                        >
                          <Trash2 className="mr-2 h-4 w-4" />
                          {language === 'de' ? 'Widerrufen' : 'Revoke'}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Revealed-token dialog — raw value shown exactly once */}
        <Dialog open={Boolean(revealedToken)} onOpenChange={(open) => { if (!open) setRevealedToken(null); }}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'Token gespeichert' : 'Token created'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Kopieren Sie das Token jetzt. Es wird aus Sicherheitsgruenden nur dieses eine Mal angezeigt und kann spaeter nicht wieder abgerufen werden.'
                  : 'Copy the token now. For security reasons it is shown only this once and cannot be retrieved later.'}
              </DialogDescription>
            </DialogHeader>
            {revealedToken && (
              <div className="space-y-4">
                <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-950 p-3 dark:border-slate-800">
                  <code className="min-w-0 flex-1 break-all font-mono text-xs text-slate-100">{revealedToken.raw}</code>
                  <Button variant="outline" size="sm" className="shrink-0" onClick={copyRevealedToken}>
                    {tokenCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                    <span className="ml-2">{tokenCopied ? (language === 'de' ? 'Kopiert' : 'Copied') : (language === 'de' ? 'Kopieren' : 'Copy')}</span>
                  </Button>
                </div>
                <div className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    {language === 'de'
                      ? 'Verwenden Sie das Token als Authorization-Header: `Authorization: Bearer <Token>`.'
                      : 'Use the token as an authorization header: `Authorization: Bearer <token>`.'}
                  </span>
                </div>
                <div className="flex justify-end">
                  <Button onClick={() => setRevealedToken(null)}>
                    {language === 'de' ? 'Fertig' : 'Done'}
                  </Button>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* Create-publish-token dialog */}
        <Dialog open={publishTokenFormOpen} onOpenChange={setPublishTokenFormOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'Publish-Token erstellen' : 'Create publish token'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Das Token wird nur einmal angezeigt. Es berechtigt ausschließlich zu öffentlichen Leseabrufen der gewählten Oberflächen.'
                  : 'The token is shown once. It only grants public read access to the selected surfaces.'}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="publish-token-label">{language === 'de' ? 'Bezeichner' : 'Label'}</Label>
                <Input
                  id="publish-token-label"
                  value={publishTokenLabel}
                  onChange={(event) => setPublishTokenLabel(event.target.value)}
                  placeholder={language === 'de' ? 'z. B. Kundenportal Frontend' : 'e.g. customer portal frontend'}
                  maxLength={100}
                />
              </div>
              <div className="space-y-2">
                <Label>{language === 'de' ? 'Oberflächen' : 'Surfaces'}</Label>
                {(['pages', 'objects', 'forms'] as PublishSurface[]).map((surface) => (
                  <div key={surface} className="flex items-center gap-2">
                    <Checkbox
                      id={`publish-surface-${surface}`}
                      checked={publishTokenSurfaces.includes(surface)}
                      onCheckedChange={(checked) => setPublishTokenSurfaces((current) =>
                        checked ? [...current, surface] : current.filter((entry) => entry !== surface),
                      )}
                    />
                    <Label htmlFor={`publish-surface-${surface}`} className="font-mono text-xs">{surface}</Label>
                  </div>
                ))}
              </div>
              <div className="space-y-2">
                <Label htmlFor="publish-token-expiry">{language === 'de' ? 'Ablaufdatum (optional)' : 'Expiry date (optional)'}</Label>
                <Input
                  id="publish-token-expiry"
                  type="date"
                  value={publishTokenExpiry}
                  onChange={(event) => setPublishTokenExpiry(event.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setPublishTokenFormOpen(false)} disabled={publishTokenSaving}>
                  {language === 'de' ? 'Abbrechen' : 'Cancel'}
                </Button>
                <Button onClick={submitNewPublishToken} disabled={publishTokenSaving || !publishTokenLabel.trim()}>
                  {publishTokenSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {language === 'de' ? 'Erstellen' : 'Create'}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* Revealed publish-token dialog — raw value shown exactly once */}
        <Dialog open={Boolean(revealedPublishToken)} onOpenChange={(open) => { if (!open) setRevealedPublishToken(null); }}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'Publish-Token gespeichert' : 'Publish token created'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Kopieren Sie das Token jetzt. Es wird aus Sicherheitsgruenden nur dieses eine Mal angezeigt.'
                  : 'Copy the token now. For security reasons it is shown only this once.'}
              </DialogDescription>
            </DialogHeader>
            {revealedPublishToken && (
              <div className="space-y-4">
                <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-950 p-3 dark:border-slate-800">
                  <code className="min-w-0 flex-1 break-all font-mono text-xs text-slate-100">{revealedPublishToken.raw}</code>
                  <Button variant="outline" size="sm" className="shrink-0" onClick={copyRevealedPublishToken}>
                    {publishTokenCopied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                    <span className="ml-2">{publishTokenCopied ? (language === 'de' ? 'Kopiert' : 'Copied') : (language === 'de' ? 'Kopieren' : 'Copy')}</span>
                  </Button>
                </div>
                <div className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    {language === 'de'
                      ? 'Hinterlegen Sie das Token im Frontend als Umgebungsvariable SPECY_API_TOKEN; Aufrufe senden `Authorization: Bearer ${SPECY_API_TOKEN}`.'
                      : 'Store the token in the frontend environment as SPECY_API_TOKEN; calls send `Authorization: Bearer ${SPECY_API_TOKEN}`.'}
                  </span>
                </div>
                <div className="flex justify-end">
                  <Button onClick={() => setRevealedPublishToken(null)}>
                    {language === 'de' ? 'Fertig' : 'Done'}
                  </Button>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* Publish-token revoke-confirmation dialog */}
        <Dialog open={Boolean(publishTokenPendingRevoke)} onOpenChange={(open) => { if (!open) setPublishTokenPendingRevoke(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'Publish-Token widerrufen?' : 'Revoke publish token?'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Öffentliche Abrufe der betroffenen Ressourcen werden sofort abgewiesen (401).'
                  : 'Public reads of the affected resources are rejected immediately (401).'}
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setPublishTokenPendingRevoke(null)}>
                {language === 'de' ? 'Abbrechen' : 'Cancel'}
              </Button>
              <Button
                variant="destructive"
                onClick={confirmRevokePublishToken}
              >
                {language === 'de' ? 'Widerrufen' : 'Revoke'}
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* Revoke-confirmation dialog */}
        <Dialog open={Boolean(tokenPendingRevoke)} onOpenChange={(open) => { if (!open) setTokenPendingRevoke(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{language === 'de' ? 'Token widerrufen?' : 'Revoke token?'}</DialogTitle>
              <DialogDescription>
                {language === 'de'
                  ? 'Widerrufene Tokens verlieren sofort ihre Gueltigkeit und koennen nicht wiederhergestellt werden.'
                  : 'Revoked tokens immediately lose validity and cannot be restored.'}
              </DialogDescription>
            </DialogHeader>
            {tokenPendingRevoke && (
              <div className="space-y-4">
                <div className="rounded-xl border border-slate-200 p-3 text-sm dark:border-slate-800">
                  <div className="font-medium text-slate-900 dark:text-slate-100">{tokenPendingRevoke.name}</div>
                  <div className="font-mono text-xs text-slate-500 dark:text-slate-400">{tokenPendingRevoke.prefix}••••••••</div>
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" onClick={() => setTokenPendingRevoke(null)}>
                    {language === 'de' ? 'Abbrechen' : 'Cancel'}
                  </Button>
                  <Button variant="destructive" onClick={confirmRevokeToken}>
                    <Trash2 className="mr-2 h-4 w-4" />
                    {language === 'de' ? 'Widerrufen' : 'Revoke'}
                  </Button>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
};

export default VerwaltungApi;
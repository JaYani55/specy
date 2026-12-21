import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Building2, CheckCircle2, ExternalLink, Link2, Loader2, Plus, RefreshCw } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useAuth } from '@/contexts/AuthContext';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import {
  createSelfWorkspace,
  fetchWorkspaceState,
  switchActiveMembership,
  type WorkspaceState,
} from '@/services/selfWorkspaceService';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { isSubTenantScopedScope, readSessionScope } from '@/lib/sessionScope';

/**
 * Forces a claim re-mint (refreshSession) and verifies the session actually
 * left the sub-tenant scope before the guard re-evaluates. Without this
 * verification the guard reads the STALE sub-scoped token and bounces the
 * user straight back to /onboarding — the "activated but nothing happens"
 * dead end (2026-12-22 UX fixes: issues 1–3).
 */
const confirmRootScope = async (): Promise<boolean> => {
  await supabase.auth.refreshSession();
  const scope = await readSessionScope();
  return !isSubTenantScopedScope(scope);
};

/**
 * Onboarding screen — two variants (Chunk 1.6 Phase C CI-25 + Chunk 1.7 §2.4,
 * D34: one screen, two variants):
 *
 * - Claim-less recovery: the active workspace membership ended — personal
 *   fallback workspace, self-service creation (flag-gated), invite link.
 * - Sub-tenant workspace overview: a sub-tenant-scoped session (SSO identity)
 *   has no console surface; this screen lists the sub-workspaces the account
 *   is a member of (cross-tenant), lets it re-mint into one of them, create
 *   an INDEPENDENT own workspace (no sub-tenant association, CI-37), or fall
 *   back to the personal workspace. No content routes mount here (German UI,
 *   K22).
 */
export default function Onboarding() {
  const { user } = useAuth();
  const { setActiveTenantId, refresh } = useActiveWorkspace();
  const navigate = useNavigate();

  const [state, setState] = useState<WorkspaceState | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [inviteLink, setInviteLink] = useState('');
  const [switching, setSwitching] = useState<string | null>(null);
  const [activeSubTenantId, setActiveSubTenantId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const [next, scope] = await Promise.all([fetchWorkspaceState(), readSessionScope()]);
        if (!cancelled) {
          setState(next);
          setActiveSubTenantId(scope.subTenantId);
        }
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : 'Status konnte nicht geladen werden.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  /** Chunk 1.7 CI-38: switches the full (tenant, sub-tenant) pointer pair; the
   *  claims re-mint on the forced session refresh. Sub-tenant targets keep the
   *  console on this overview (an SSO identity has no content surface); root
   *  targets open the console workspace. The card reflects the activated
   *  scope, and the state is re-fetched so the overview never shows a stale
   *  "not activated" view. */
  const openSubWorkspace = async (tenantId: string, subTenantId: string) => {
    if (switching) return;
    setSwitching(subTenantId);
    try {
      await switchActiveMembership(tenantId, subTenantId);
      await supabase.auth.refreshSession();
      await refresh();
      const next = await fetchWorkspaceState();
      setState(next);
      toast.success('Zugang aktiviert.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Der Zugang konnte nicht aktiviert werden.');
    } finally {
      setSwitching(null);
    }
  };

  const openPersonalWorkspace = async () => {
    if (!state?.personalWorkspaceId) return;
    setSwitching(state.personalWorkspaceId);
    try {
      await switchActiveMembership(state.personalWorkspaceId, null);
      const rootConfirmed = await confirmRootScope();
      if (!rootConfirmed) {
        // The re-mint did not leave the sub-tenant scope (e.g. the switch RPC
        // was rejected server-side) — surface it instead of navigating into
        // a guard bounce-back.
        toast.error('Der Arbeitsbereich konnte nicht aktiviert werden. Bitte erneut versuchen.');
        return;
      }
      setActiveTenantId(state.personalWorkspaceId);
      navigate('/', { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Der Arbeitsbereich konnte nicht aktiviert werden.');
    } finally {
      setSwitching(null);
    }
  };

  const handleCreate = async () => {
    if (!name.trim() || creating) return;
    setCreating(true);
    try {
      await createSelfWorkspace(name.trim());
      // The API switches the active membership server-side; the claims only
      // change at the NEXT mint — without the forced refresh the guard reads
      // the stale (membership-less/sub-scoped) token and bounces the user
      // back to /onboarding (2026-12-22 UX fix, issue 2).
      const rootConfirmed = await confirmRootScope();
      if (!rootConfirmed) {
        toast.error('Der Arbeitsbereich wurde erstellt, konnte aber nicht aktiviert werden. Bitte Seite neu laden.');
        await refresh();
        return;
      }
      toast.success('Arbeitsbereich wurde erstellt.');
      await refresh();
      navigate('/', { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Der Arbeitsbereich konnte nicht erstellt werden.');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinLink = () => {
    const match = inviteLink.match(/\/register\/([A-Za-z0-9_-]+)/);
    if (!match) {
      toast.error('Der Link enthält keinen gültigen Einladungsschlüssel.');
      return;
    }
    navigate(`/register/${match[1]}`);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-950 p-4">
      <div className="w-full max-w-lg space-y-4">
        <div className="text-center mb-6">
          <Building2 className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">
            Willkommen zurück
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {state?.hasSubTenantMemberships
              ? 'Dieses Konto ist als externer Zugang für Arbeitsbereiche verbunden. Es hat keinen Console-Zugriff auf deren Inhalte.'
              : state?.hasActiveMembership
                ? 'Du bist Mitglied in einem Arbeitsbereich. Du kannst hier jederzeit einen eigenen Arbeitsbereich erstellen oder über einen Einladungslink beitreten.'
                : 'Deine bisherige Arbeitsbereich-Mitgliedschaft ist nicht mehr aktiv. Richte deinen Arbeitsbereich ein oder tritt einem bestehenden bei.'}
          </p>
        </div>

        {loading ? (
          <Card>
            <CardContent className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </CardContent>
          </Card>
        ) : (
          <>
            {state?.subTenantMemberships && state.subTenantMemberships.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Externe Zugänge</CardTitle>
                  <CardDescription>
                    Sub-Arbeitsbereiche, in denen dieses Konto als Zugang für externe Anwendungen hinterlegt ist. Die Auswahl aktiviert den Zugang (SSO); Inhalte bleiben über die Schnittstellen der jeweiligen Anwendung erreichbar.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  {state.subTenantMemberships.map((membership) => {
                    const isActive = membership.sub_tenant_id === activeSubTenantId;
                    return (
                      <button
                        key={membership.sub_tenant_id}
                        type="button"
                        className="w-full flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-muted/60 disabled:opacity-60"
                        disabled={switching !== null || isActive}
                        onClick={() => void openSubWorkspace(membership.tenant_id, membership.sub_tenant_id)}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <ExternalLink className="h-4 w-4 shrink-0 text-muted-foreground" />
                          <span className="truncate">
                            <span className="font-medium">{membership.sub_tenant_name ?? membership.sub_tenant_id}</span>
                            {membership.tenant_name && (
                              <span className="block text-xs text-muted-foreground truncate">
                                {membership.tenant_name}
                              </span>
                            )}
                          </span>
                        </span>
                        {switching === membership.sub_tenant_id ? (
                          <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                        ) : isActive ? (
                          <span className="flex items-center gap-1 text-xs text-primary shrink-0">
                            <CheckCircle2 className="h-4 w-4" />
                            Aktiv
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground shrink-0">Aktivieren</span>
                        )}
                      </button>
                    );
                  })}
                </CardContent>
              </Card>
            )}

            {state?.personalWorkspaceId && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Dein persönlicher Arbeitsbereich</CardTitle>
                  <CardDescription>
                    Dein eigener Arbeitsbereich steht dir jederzeit zur Verfügung.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button className="w-full" onClick={openPersonalWorkspace} disabled={switching !== null}>
                    <RefreshCw className="mr-2 h-4 w-4" />
                    Persönlichen Arbeitsbereich öffnen
                  </Button>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Eigenen Arbeitsbereich erstellen</CardTitle>
                <CardDescription>
                  {state?.canCreate
                    ? 'Erstelle einen eigenen Arbeitsbereich für deine Projekte. Du bist dort Administrator.'
                    : state && !state.allowIndependentWorkspace
                      ? 'Das Erstellen eigener Arbeitsbereiche ist für dein Konto deaktiviert.'
                      : 'Das Limit eigener Arbeitsbereiche ist erreicht.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="onboarding-workspace-name">Name</Label>
                  <Input
                    id="onboarding-workspace-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={80}
                    disabled={!state?.canCreate}
                    placeholder="Mein Arbeitsbereich"
                  />
                </div>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      {/* span wrapper: a disabled button emits no pointer
                          events, so the tooltip trigger needs a host. */}
                      <span className="w-full block">
                        <Button
                          className="w-full"
                          onClick={() => void handleCreate()}
                          disabled={!state?.canCreate || !name.trim() || creating}
                        >
                          {creating ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <Plus className="mr-2 h-4 w-4" />
                          )}
                          Arbeitsbereich erstellen
                        </Button>
                      </span>
                    </TooltipTrigger>
                    {state && !state.canCreate && state.allowIndependentWorkspace && (
                      <TooltipContent>
                        Du kannst maximal {state.maxWorkspaces} Arbeitsbereiche erstellen.
                      </TooltipContent>
                    )}
                  </Tooltip>
                </TooltipProvider>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Mit Einladungslink beitreten</CardTitle>
                <CardDescription>
                  Du hast einen Einladungs- oder Registrierungslink erhalten? Füge ihn hier ein.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="onboarding-invite-link">Einladungslink</Label>
                  <Input
                    id="onboarding-invite-link"
                    value={inviteLink}
                    onChange={(event) => setInviteLink(event.target.value)}
                    placeholder="https://…/register/…"
                  />
                </div>
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={handleJoinLink}
                  disabled={!inviteLink.trim()}
                >
                  <Link2 className="mr-2 h-4 w-4" />
                  Einladung öffnen
                </Button>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}

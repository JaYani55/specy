import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Building2, Link2, Loader2, Plus, RefreshCw } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/contexts/AuthContext';
import { useActiveWorkspace } from '@/contexts/ActiveWorkspaceContext';
import {
  createSelfWorkspace,
  fetchWorkspaceState,
  type WorkspaceState,
} from '@/services/selfWorkspaceService';
import { toast } from 'sonner';

/**
 * Onboarding screen for workspace-less users (Chunk 1.6 Phase C, CI-25):
 * shown when no active workspace membership resolves — e.g. after being
 * removed from a workspace. Offers the personal fallback workspace, self-
 * service workspace creation (when the super-admin option allows it) and
 * joining via invitation link. German UI (K22).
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

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const next = await fetchWorkspaceState();
        if (!cancelled) setState(next);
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

  const openPersonalWorkspace = () => {
    if (!state?.personalWorkspaceId) return;
    setActiveTenantId(state.personalWorkspaceId);
    navigate('/', { replace: true });
  };

  const handleCreate = async () => {
    if (!name.trim() || creating) return;
    setCreating(true);
    try {
      await createSelfWorkspace(name.trim());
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
            {state?.hasActiveMembership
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
            {state?.personalWorkspaceId && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Dein persönlicher Arbeitsbereich</CardTitle>
                  <CardDescription>
                    Dein eigener Arbeitsbereich steht dir jederzeit zur Verfügung.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button className="w-full" onClick={openPersonalWorkspace}>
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

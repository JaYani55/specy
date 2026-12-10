import { useCallback, useEffect, useState } from 'react';
import { Loader2, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useTheme } from '@/contexts/ThemeContext';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  createEntryGrant,
  getGrantTargets,
  listEntryGrants,
  revokeEntryGrant,
  type EntryGrant,
  type EntryType,
  type GrantPermission,
  type GranteeKind,
} from '@/services/entryGrantsService';

const GRANTEE_KIND_LABELS: Record<GranteeKind, { en: string; de: string }> = {
  tenant: { en: 'Workspace', de: 'Workspace' },
  tenant_role: { en: 'Role', de: 'Rolle' },
  user: { en: 'User ID', de: 'Benutzer-ID' },
  sub_tenant: { en: 'Sub-workspace', de: 'Sub-Arbeitsbereich' },
};

const PERMISSION_LABELS: Record<GrantPermission, { en: string; de: string }> = {
  read: { en: 'Read', de: 'Lesen' },
  write: { en: 'Read & Write', de: 'Lesen & Schreiben' },
};

interface EntryGrantsPanelProps {
  entryType: EntryType;
  entryId: string;
}

/**
 * Unified "Zugriff" grants panel (Phase D): atomic per-entry shares managed by
 * the owning-tenant admin. Objects first (RPC-level enforcement — CI-17);
 * field-level restriction is opt-in via a bound object role policy.
 */
export function EntryGrantsPanel({ entryType, entryId }: EntryGrantsPanelProps) {
  const { language } = useTheme();
  const [grants, setGrants] = useState<EntryGrant[]>([]);
  const [targets, setTargets] = useState<{ roles: { name: string }[]; sub_tenants: { id: string; name: string; status: string }[] }>({ roles: [], sub_tenants: [] });
  const [isLoading, setIsLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [granteeKind, setGranteeKind] = useState<GranteeKind>('tenant_role');
  const [permission, setPermission] = useState<GrantPermission>('read');
  const [roleName, setRoleName] = useState('');
  const [targetTenantId, setTargetTenantId] = useState('');
  const [targetUserId, setTargetUserId] = useState('');
  const [targetSubTenantId, setTargetSubTenantId] = useState('');
  const [policyId, setPolicyId] = useState('');
  const [expiresAt, setExpiresAt] = useState('');

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [grantsData, targetsData] = await Promise.all([
        listEntryGrants(entryType, entryId),
        getGrantTargets(entryType, entryId).catch(() => ({ roles: [], sub_tenants: [] })),
      ]);
      setGrants(grantsData);
      setTargets(targetsData);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Freigaben konnten nicht geladen werden.');
    } finally {
      setIsLoading(false);
    }
  }, [entryType, entryId]);

  useEffect(() => {
    void load();
  }, [load]);

  const resetDraft = useCallback(() => {
    setGranteeKind('tenant_role');
    setPermission('read');
    setRoleName('');
    setTargetTenantId('');
    setTargetUserId('');
    setTargetSubTenantId('');
    setPolicyId('');
    setExpiresAt('');
  }, []);

  const handleCreate = async () => {
    setIsSaving(true);
    setError(null);
    try {
      await createEntryGrant(entryType, entryId, {
        grantee_kind: granteeKind,
        permission,
        ...(granteeKind === 'tenant_role' ? { grantee_tenant_role: roleName } : {}),
        ...(granteeKind === 'tenant' ? { grantee_tenant_id: targetTenantId } : {}),
        ...(granteeKind === 'user' ? { grantee_user_id: targetUserId } : {}),
        ...(granteeKind === 'sub_tenant' ? { grantee_sub_tenant_id: targetSubTenantId } : {}),
        ...(policyId ? { object_policy_id: policyId } : {}),
        ...(expiresAt ? { expires_at: new Date(expiresAt).toISOString() } : {}),
      });
      setDialogOpen(false);
      resetDraft();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Die Freigabe konnte nicht erstellt werden.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleRevoke = async (grantId: string) => {
    setError(null);
    try {
      await revokeEntryGrant(grantId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Die Freigabe konnte nicht widerrufen werden.');
    }
  };

  const granteeLabel = (grant: EntryGrant): string => {
    switch (grant.grantee_kind) {
      case 'tenant':
        return grant.grantee_tenant_id?.slice(0, 8) ?? '—';
      case 'tenant_role':
        return grant.grantee_tenant_role ?? '—';
      case 'user':
        return grant.grantee_user_id?.slice(0, 8) ?? '—';
      case 'sub_tenant':
        return targets.sub_tenants.find((s) => s.id === grant.grantee_sub_tenant_id)?.name
          ?? grant.grantee_sub_tenant_id?.slice(0, 8) ?? '—';
      default:
        return '—';
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label className="text-sm font-medium">
          {language === 'en' ? 'Shared access' : 'Freigegebener Zugriff'}
        </Label>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            resetDraft();
            setDialogOpen(true);
          }}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {language === 'en' ? 'Grant access' : 'Zugriff freigeben'}
        </Button>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}

      {isLoading ? (
        <div className="flex min-h-[60px] items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : grants.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {language === 'en'
            ? 'No explicit shares. Access follows the regular workspace rules.'
            : 'Keine expliziten Freigaben. Der Zugriff folgt den regulären Arbeitsbereichsregeln.'}
        </p>
      ) : (
        <ul className="space-y-2">
          {grants.map((grant) => (
            <li
              key={grant.id}
              className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm"
            >
              <ShieldCheck className={`h-4 w-4 ${grant.revoked_at ? 'text-muted-foreground' : 'text-primary'}`} />
              <Badge variant="secondary">{GRANTEE_KIND_LABELS[grant.grantee_kind][language === 'en' ? 'en' : 'de']}</Badge>
              <span className="font-medium">{granteeLabel(grant)}</span>
              <Badge variant="outline">{PERMISSION_LABELS[grant.permission][language === 'en' ? 'en' : 'de']}</Badge>
              {grant.object_policy_id && (
                <Badge variant="outline" className="font-mono text-xs">
                  {language === 'en' ? 'Field policy' : 'Feldrichtlinie'}: {grant.object_policy_id.slice(0, 8)}
                </Badge>
              )}
              {grant.expires_at && (
                <span className="text-xs text-muted-foreground">
                  {language === 'en' ? 'until' : 'bis'} {new Date(grant.expires_at).toLocaleDateString(language === 'en' ? 'en-GB' : 'de-DE')}
                </span>
              )}
              {grant.revoked_at ? (
                <Badge variant="secondary">{language === 'en' ? 'Revoked' : 'Widerrufen'}</Badge>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-destructive"
                  onClick={() => void handleRevoke(grant.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {language === 'en' ? 'Revoke' : 'Widerrufen'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={dialogOpen} onOpenChange={(open) => { if (!open && !isSaving) setDialogOpen(false); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{language === 'en' ? 'Grant access' : 'Zugriff freigeben'}</DialogTitle>
            <DialogDescription>
              {language === 'en'
                ? 'Share this entry with a workspace, role, user or sub-workspace.'
                : 'Diesen Eintrag für einen Workspace, eine Rolle, einen Benutzer oder einen Sub-Arbeitsbereich freigeben.'}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Recipient type' : 'Empfängertyp'}</Label>
                <Select value={granteeKind} onValueChange={(v) => setGranteeKind(v as GranteeKind)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(GRANTEE_KIND_LABELS) as GranteeKind[]).map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {GRANTEE_KIND_LABELS[kind][language === 'en' ? 'en' : 'de']}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Permission' : 'Berechtigung'}</Label>
                <Select value={permission} onValueChange={(v) => setPermission(v as GrantPermission)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="read">{PERMISSION_LABELS.read[language === 'en' ? 'en' : 'de']}</SelectItem>
                    <SelectItem value="write">{PERMISSION_LABELS.write[language === 'en' ? 'en' : 'de']}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {granteeKind === 'tenant_role' && (
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Role' : 'Rolle'}</Label>
                <Select value={roleName} onValueChange={setRoleName}>
                  <SelectTrigger><SelectValue placeholder={language === 'en' ? 'Select role' : 'Rolle wählen'} /></SelectTrigger>
                  <SelectContent>
                    {targets.roles.map((role) => (
                      <SelectItem key={role.name} value={role.name}>{role.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {granteeKind === 'tenant' && (
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Workspace ID' : 'Workspace-ID'}</Label>
                <Input value={targetTenantId} onChange={(e) => setTargetTenantId(e.target.value)} placeholder="00000000-0000-…" className="font-mono text-sm" />
              </div>
            )}
            {granteeKind === 'user' && (
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'User ID' : 'Benutzer-ID'}</Label>
                <Input value={targetUserId} onChange={(e) => setTargetUserId(e.target.value)} placeholder="00000000-0000-…" className="font-mono text-sm" />
              </div>
            )}
            {granteeKind === 'sub_tenant' && (
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Sub-workspace' : 'Sub-Arbeitsbereich'}</Label>
                <Select value={targetSubTenantId} onValueChange={setTargetSubTenantId}>
                  <SelectTrigger><SelectValue placeholder={language === 'en' ? 'Select sub-workspace' : 'Sub-Arbeitsbereich wählen'} /></SelectTrigger>
                  <SelectContent>
                    {targets.sub_tenants.filter((s) => s.status === 'active').map((sub) => (
                      <SelectItem key={sub.id} value={sub.id}>{sub.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Field policy (optional)' : 'Feldrichtlinie (optional)'}</Label>
                <Input value={policyId} onChange={(e) => setPolicyId(e.target.value)} placeholder={language === 'en' ? 'Object role policy ID' : 'Object-Rollenrichtlinien-ID'} className="font-mono text-sm" />
              </div>
              <div className="space-y-1.5">
                <Label>{language === 'en' ? 'Expires (optional)' : 'Läuft ab (optional)'}</Label>
                <Input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={isSaving}>
              {language === 'en' ? 'Cancel' : 'Abbrechen'}
            </Button>
            <Button onClick={() => void handleCreate()} disabled={isSaving || (granteeKind === 'tenant_role' && !roleName) || (granteeKind === 'tenant' && !targetTenantId) || (granteeKind === 'user' && !targetUserId) || (granteeKind === 'sub_tenant' && !targetSubTenantId)}>
              {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {language === 'en' ? 'Grant' : 'Freigeben'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

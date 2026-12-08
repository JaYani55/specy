import { useEffect, useState } from 'react';
import { useTheme } from '@/contexts/ThemeContext';
import { ChevronDown, ChevronUp, Eye, Globe, Lock, Shield, User, Users, Loader2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import {
  fetchEntityVisibility,
  type VisibilityLookup,
  type VisibilityAudience,
  type VisibilityEntityType,
} from '@/services/visibilityService';

const AUDIENCE_ICONS: Record<VisibilityAudience['key'], React.ComponentType<{ className?: string }>> = {
  owner: User,
  workspace: Users,
  system_users: Shield,
  public_web: Globe,
  public_share: Globe,
  public_api: Globe,
  public_token: Lock,
  public_delivery: Globe,
  none: Lock,
};

interface WhoCanViewPanelProps {
  entityType: VisibilityEntityType;
  entityId: string | null | undefined;
  entityName: string | null | undefined;
}

/**
 * Collapsible "Wer kann … sehen?" panel for entity editors. Renders nothing
 * while the id is missing (unsaved entities) or when the visibility lookup
 * is unavailable (no access / API error) — never intrusive.
 */
const WhoCanViewPanel: React.FC<WhoCanViewPanelProps> = ({ entityType, entityId, entityName }) => {
  const { language } = useTheme();
  const de = language !== 'en';

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [lookup, setLookup] = useState<VisibilityLookup | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLookup(null);
    setLoaded(false);
    if (!entityId) return;
    let cancelled = false;
    setLoading(true);
    fetchEntityVisibility(entityType, entityId)
      .then((data) => {
        if (!cancelled) setLookup(data);
      })
      .catch(() => {
        if (!cancelled) setLookup({ status: 'unavailable', data: null });
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [entityType, entityId]);

  // Unsaved entities (no id yet): show an inert hint only.
  if (!entityId) {
    return null;
  }

  // No access / not found: render nothing (no leak, no clutter).
  if (loaded && lookup && lookup.status === 'forbidden') {
    return null;
  }

  const unavailable = loaded && (!lookup || lookup.status === 'unavailable');
  const audiences = lookup?.status === 'ok' ? lookup.data.audiences : [];
  const resolvedName = lookup?.data?.entity.name ?? entityName;

  const title = de
    ? `Wer kann „${resolvedName || 'diesen Eintrag'}“ sehen?`
    : `Who can view "${resolvedName || 'this entry'}"?`;

  return (
    <Card className="border-0 shadow-sm">
      <CardContent className="p-0">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left"
          aria-expanded={open}
        >
          <span className="flex items-center gap-2 text-sm font-medium">
            <Eye className="h-4 w-4 text-muted-foreground" />
            {title}
          </span>
          {loading && !loaded ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          ) : open ? (
            <ChevronUp className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          )}
        </button>

        {open && (
          <div className="space-y-2 border-t px-4 py-3">
            {loading && !lookup ? (
              <div className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {de ? 'Wird geladen…' : 'Loading…'}
              </div>
            ) : unavailable ? (
              <p className="text-sm text-muted-foreground">
                {de
                  ? 'Die Sichtbarkeitsinformationen sind derzeit nicht verfügbar.'
                  : 'Visibility information is currently unavailable.'}
              </p>
            ) : (
              (lookup?.status === 'ok' ? lookup.data.audiences : []).map((audience) => {
                const Icon = AUDIENCE_ICONS[audience.key] ?? Users;
                return (
                  <div key={audience.key} className="flex items-start gap-2">
                    <Icon className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" />
                    <div>
                      <p className="text-sm">{audience.label}</p>
                      {audience.hint && (
                        <p className="text-xs text-muted-foreground">{audience.hint}</p>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
};

export default WhoCanViewPanel;

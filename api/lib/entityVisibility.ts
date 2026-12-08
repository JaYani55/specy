/**
 * Entity visibility explainer ("Wer kann das sehen?").
 *
 * Pure computation of the audiences that can currently VIEW an entity, derived
 * from DB truth (row flags) — mirroring the shipped RLS contract after
 * 202612070001_console_published_scope_fix.sql:
 *
 *   Console (authenticated role):
 *   - Tenant-owned rows: membership/ownership only (can_access_owned_row).
 *   - System-owned rows (owner_user_id IS NULL / tenant_id IS NULL for
 *     llm_specs): platform surface — visible to all authenticated users.
 *
 *   Public web (anon role / public REST delivery):
 *   - Published rows of ANY workspace are anon-readable unless gated
 *     (api_token_required / requires_auth) or not shared (forms).
 *   - Tenant-owned page_schemas are NOT anon-readable; their published content
 *     is delivered through the registered schema's public REST endpoint
 *     (admin-client based).
 *   - Products/events reach the public web exclusively through their linked
 *     delivery page (published page on a registered schema).
 *
 * Row shape per type (documented in loaders in api/routes/visibility.ts).
 */

export type VisibilityEntityType =
  | 'page'
  | 'page_schema'
  | 'form'
  | 'object'
  | 'product'
  | 'event'
  | 'llm_spec';

export type VisibilityRow = Record<string, unknown>;

export interface VisibilityContext {
  /** Display name of the owning workspace (null = system/global). */
  tenantName: string | null;
  /** Whether the asking user is the row's owner/creator. */
  callerIsOwner: boolean;
  /** Whether the asking user holds an active membership in the row's workspace. */
  callerIsTenantMember: boolean;
  /** status of the linked delivery page (products/events), when resolved. */
  linkedPageStatus?: string | null;
}

export interface VisibilityAudience {
  /** Stable machine key (frontend icons/translations). */
  key:
    | 'owner'
    | 'workspace'
    | 'system_users'
    | 'public_web'
    | 'public_share'
    | 'public_api'
    | 'public_token'
    | 'public_delivery'
    | 'none';
  /** German, user-facing label. */
  label: string;
  /** Optional explanatory hint. */
  hint?: string;
}

const PUBLISHED = 'published';

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
}

export function isSystemOwned(entityType: VisibilityEntityType, row: VisibilityRow): boolean {
  switch (entityType) {
    case 'page':
    case 'page_schema':
    case 'form':
    case 'object':
      return row.owner_user_id == null;
    case 'llm_spec':
      return row.tenant_id == null; // global specs are the tenant-unassigned rows
    case 'product':
    case 'event':
      return row.tenant_id == null;
  }
}

function consoleAudiences(
  audiences: VisibilityAudience[],
  ctx: VisibilityContext,
  systemOwned: boolean,
  tenantId: string | null,
  hasOwner: boolean,
): void {
  if (systemOwned) {
    audiences.push({
      key: 'system_users',
      label: 'Alle angemeldeten Benutzer (System-Inhalt)',
      hint: 'Plattform-eigener Inhalt, sichtbar für jede angemeldete Person.',
    });
    return;
  }

  if (hasOwner && ctx.callerIsOwner) {
    audiences.push({
      key: 'owner',
      label: 'Du (Besitzer des Eintrags)',
    });
  }
  if (tenantId || ctx.callerIsTenantMember) {
    audiences.push({
      key: 'workspace',
      label: ctx.tenantName
        ? `Mitglieder von „${ctx.tenantName}“`
        : 'Mitglieder des Arbeitsbereichs',
      hint: 'Lesen im Dashboard; Schreiben erfordert die entsprechende Rolle.',
    });
  }
}

function publicWebAudience(
  audiences: VisibilityAudience[],
  gated: boolean,
  hint?: string,
): void {
  if (gated) {
    audiences.push({
      key: 'public_token',
      label: 'Öffentliches Web mit Publish-Token',
      hint: 'Anonyme Aufrufe erfordern einen gültigen Publish-Token (fpt_…).',
    });
  } else {
    audiences.push({
      key: 'public_web',
      label: 'Öffentliches Web (anonyme Besucher)',
      hint: hint ?? 'Lesbar über bereitgestellte Frontends und öffentliche APIs.',
    });
  }
}

/** Only some entity types carry an owner/creator column. */
function hasOwnerColumn(entityType: VisibilityEntityType): boolean {
  return entityType !== 'product' && entityType !== 'event';
}

export function computeEntityVisibility(
  entityType: VisibilityEntityType,
  row: VisibilityRow,
  ctx: VisibilityContext,
): VisibilityAudience[] {
  const audiences: VisibilityAudience[] = [];
  const systemOwned = isSystemOwned(entityType, row);
  const tenantId = row.tenant_id == null ? null : String(row.tenant_id);
  const status = str(row.status);
  const tokenGated = bool(row.api_token_required);

  consoleAudiences(audiences, ctx, systemOwned, tenantId, hasOwnerColumn(entityType));

  switch (entityType) {
    case 'page': {
      if (status === PUBLISHED) {
        publicWebAudience(audiences, tokenGated);
      }
      break;
    }
    case 'page_schema': {
      if (systemOwned) {
        const isDefault = bool(row.is_default);
        const registered = str(row.registration_status) === 'registered';
        if (isDefault || registered) {
          audiences.push({
            key: 'public_web',
            label: 'Öffentliches Web (anonyme Besucher)',
            hint: 'Schema-Definition lesbar über die öffentlichen Spec-Endpunkte.',
          });
        }
      } else if (str(row.registration_status) === 'registered') {
        audiences.push({
          key: 'public_delivery',
          label: 'Öffentliche Bereitstellung über die Schema-API',
          hint: 'Registriertes Schema: veröffentlichte Seiten werden über /api/schemas/<slug>/pages ausgeliefert.',
        });
      }
      break;
    }
    case 'form': {
      const shareEnabled = bool(row.share_enabled);
      const apiEnabled = bool(row.api_enabled);
      if (status === PUBLISHED && (shareEnabled || apiEnabled)) {
        publicWebAudience(audiences, tokenGated);
      }
      break;
    }
    case 'object': {
      if (status === PUBLISHED && bool(row.api_enabled)) {
        if (bool(row.requires_auth)) {
          audiences.push({
            key: 'public_api',
            label: 'Authentifizierte API-Aufrufe',
            hint: 'Lesbar für angemeldete Clients über die Objekt-API.',
          });
        } else {
          publicWebAudience(audiences, tokenGated, 'Lesbar über die öffentliche REST-API und get_object.');
        }
      }
      break;
    }
    case 'llm_spec': {
      if (status === PUBLISHED && bool(row.is_public)) {
        audiences.push({
          key: 'public_api',
          label: 'Öffentliche API (MCP/Agenten)',
          hint: systemOwned
            ? 'Globale Spec — lesbar für angemeldete und anonyme Clients.'
            : 'Öffentliche Spec — lesbar über die öffentlichen Spec-Endpunkte.',
        });
      }
      break;
    }
    case 'product':
    case 'event': {
      if (ctx.linkedPageStatus === PUBLISHED) {
        audiences.push({
          key: 'public_web',
          label: 'Öffentliches Web (anonyme Besucher)',
          hint:
            entityType === 'product'
              ? 'Sichtbar auf der veröffentlichten Produktseite und im Katalog.'
              : 'Sichtbar auf der veröffentlichten Veranstaltungsseite.',
        });
      }
      break;
    }
  }

  if (audiences.length === 0) {
    audiences.push({
      key: 'none',
      label: 'Derzeit niemand außerhalb des Arbeitsbereichs',
    });
  }

  return audiences;
}

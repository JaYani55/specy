import { BindingValidationError } from './bindingValidation.ts';

interface ErrorShape {
  code?: string;
  message?: string;
}

function shape(error: unknown): ErrorShape {
  if (!error || typeof error !== 'object') return {};
  const candidate = error as Record<string, unknown>;
  return {
    code: typeof candidate.code === 'string' ? candidate.code : undefined,
    message: error instanceof Error
      ? error.message
      : typeof candidate.message === 'string' ? candidate.message : undefined,
  };
}

/**
 * Maps PostgREST/PostgreSQL failures to safe, actionable dashboard errors.
 * Raw database details never become part of the API DTO.
 */
export function projectContentAssignmentError(error: unknown): BindingValidationError {
  const { code, message = '' } = shape(error);
  const normalized = message.toLowerCase();

  if (code === 'PGRST202' || code === '42883' || code === '42P01'
    || normalized.includes('schema cache')
    || normalized.includes('registration forms remain workspace-shared')) {
    return new BindingValidationError(
      'Die Projektinhalte-Migration ist noch nicht vollständig aktiv. Bitte Migration 202612280004 anwenden und das API-Schema neu laden.',
      503,
      'content_assignment_migration_required',
    );
  }
  if (code === '22P02' && normalized.includes('invalid input syntax for type uuid')) {
    return new BindingValidationError(
      'Die Datenbank-Zuweisungsfunktion verwendet einen falschen ID-Typ. Bitte Migration 202612290002 anwenden und die Zuweisung erneut versuchen.',
      503,
      'content_assignment_migration_required',
    );
  }
  if (code === '42703' || normalized.includes('has no field')) {
    const batchRecord = normalized.includes('record "v_row"');
    return new BindingValidationError(
      batchRecord
        ? 'Die Datenbank-Zuweisungsfunktion passt nicht zum Inhaltsschema. Bitte Migration 202612290002 anwenden und die Zuweisung erneut versuchen.'
        : 'Der Datenbank-Trigger passt nicht zum Inhaltsschema. Bitte Migration 202612280005 anwenden und die Zuweisung erneut versuchen.',
      503,
      'content_assignment_migration_required',
    );
  }
  if (code === '42501' || normalized.includes('insufficient_privilege')
    || normalized.includes('permission') || normalized.includes(' required')) {
    const permission = message.match(/(?:projects|pages|forms|objects|products)\.[a-z.]+/i)?.[0];
    return new BindingValidationError(
      permission
        ? `Die Berechtigung „${permission}“ fehlt für diese Zuweisung.`
        : 'Die erforderliche Inhalts- oder Projektberechtigung fehlt.',
      403,
      'content_assignment_permission_required',
    );
  }
  if (code === '55P03' || normalized.includes('concurrent') || normalized.includes('changed concurrently')) {
    return new BindingValidationError(
      'Der Inhalt wurde zwischenzeitlich geändert. Bitte lade die Inhaltsübersicht neu und versuche es erneut.',
      409,
      'content_assignment_concurrent_update',
    );
  }
  if (code === 'P0002' || normalized.includes('not found')) {
    return new BindingValidationError(
      'Der Inhalt oder seine Verknüpfung wurde nicht gefunden. Bitte lade die Übersicht neu.',
      404,
      'content_assignment_not_found',
    );
  }
  if (normalized.includes('must not be selected together')) {
    return new BindingValidationError(
      'Registrierungslink und zugehöriges Formular wurden beide ausgewählt. Bitte wähle nur einen der beiden Einträge.',
      409,
      'content_assignment_duplicate_registration',
    );
  }
  if (normalized.includes('incompatible page/schema references')) {
    return new BindingValidationError(
      'Seiten und ihr Schema müssen denselben Projektbezug haben. Bestätige die abhängigen Produktaggregate/Seiten in der Inhaltsübersicht, damit sie zusammen mit dem Schema zugewiesen werden.',
      409,
      'content_assignment_scope_conflict',
    );
  }
  if (code === '23503' || code === '23514'
    || normalized.includes('not available') || normalized.includes('incompatible')
    || normalized.includes('divergent') || normalized.includes('orphan')) {
    return new BindingValidationError(
      'Der Inhalt oder seine Abhängigkeiten haben einen anderen Projektbezug. Bitte lade beide Übersichten neu.',
      409,
      'content_assignment_scope_conflict',
    );
  }
  return new BindingValidationError(
    'Inhalte konnten nicht zugewiesen werden. Bitte lade die Übersicht neu; bei wiederholtem Fehler muss der API-Protokollcode geprüft werden.',
    409,
    'content_assignment_failed',
  );
}

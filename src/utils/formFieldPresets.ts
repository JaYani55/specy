import type { FormFieldType } from '../types/forms';

/**
 * Field types that only make sense in polls and must not be selectable in
 * plain forms. `participant_name` is a label-level preset over `text`, so it
 * is not a distinct field type (the UI presets handle it separately).
 */
export const POLL_ONLY_FORM_FIELD_TYPES: readonly FormFieldType[] = ['consent-poll', 'consent-vote'];

const POLL_ONLY_SET = new Set<FormFieldType>(POLL_ONLY_FORM_FIELD_TYPES);

export const isPollOnlyFormFieldType = (type: FormFieldType): boolean => POLL_ONLY_SET.has(type);

export type FormBuilderMode = 'form' | 'poll' | 'registration';

/**
 * Reserved names of the locked registration system blocks (e-mail / username
 * / password). Mirrors the DB schema guard
 * (`guard_registration_form_schema_trigger`) and the server-side
 * `REGISTRATION_FORM_SYSTEM_FIELD_NAMES` — the builder locks these by name in
 * registration mode, even when a legacy row lost its `system` flag.
 */
export const REGISTRATION_SYSTEM_FIELD_NAMES: readonly string[] = [
  'registration_email',
  'registration_username',
  'registration_password',
];

/**
 * True when a field is a locked registration system block (by flag or by
 * reserved name) in registration mode.
 */
export const isLockedRegistrationField = (
  field: { system?: boolean; name: string },
  mode: FormBuilderMode,
): boolean => mode === 'registration' && (field.system === true || REGISTRATION_SYSTEM_FIELD_NAMES.includes(field.name));

/**
 * True when a builder preset / field type may be added to a form of the given
 * mode. Poll-only blocks (consent poll, consent vote, participant-name
 * preset) are selectable exclusively in polls.
 */
export const isFieldPresetSelectable = (type: FormFieldType, mode: FormBuilderMode): boolean => (
  mode === 'poll' || !isPollOnlyFormFieldType(type)
);

/**
 * Returns a field key derived from `base` that does not collide with
 * `existingNames` by appending `_2`, `_3`, … as needed. Keeps schema keys
 * unique when the generic index-based naming would collide after deletions
 * (e.g. existing text_1 + text_3, next generated text_3).
 */
export const uniqueFormFieldName = (base: string, existingNames: Iterable<string>): string => {
  const taken = new Set(existingNames);
  if (!taken.has(base)) return base;

  let counter = 2;
  while (taken.has(`${base}_${counter}`)) {
    counter += 1;
  }
  return `${base}_${counter}`;
};

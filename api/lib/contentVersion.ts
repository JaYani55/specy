import { BindingValidationError } from './bindingValidation.ts';

export class ContentVersionConflict extends BindingValidationError {
  readonly currentVersion: number;

  constructor(currentVersion: number) {
    super('Version conflict.', 409, 'version_conflict');
    this.name = 'ContentVersionConflict';
    this.currentVersion = currentVersion;
  }
}

/** Optional for legacy routes; mandatory at the repository-sync boundary. */
export function parseExpectedVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new BindingValidationError('expected_version must be a positive integer.', 422, 'invalid_expected_version');
  }
  return value;
}

export function assertContentVersion(current: unknown, expected: number | undefined): void {
  if (expected === undefined) return;
  const currentVersion = Number(current);
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
    throw new BindingValidationError('The current content version is invalid.', 500, 'invalid_content_version');
  }
  if (currentVersion !== expected) throw new ContentVersionConflict(currentVersion);
}

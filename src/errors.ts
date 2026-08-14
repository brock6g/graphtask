// The only shared caught-error helpers. Catch variables stay `unknown`; these
// two narrow them for logging and for pg error-code checks. Custom error
// classes (BatchError, search config errors, …) declare their own fields in
// their owning module and narrow with `instanceof` — no universal hierarchy.

export function errorMessage(value: unknown): string {
  if (value instanceof Error && typeof value.message === 'string') {
    return value.message;
  }
  return String(value);
}

export function isErrorWithCode(
  value: unknown,
): value is Error & { code: string } {
  if (!(value instanceof Error)) return false;
  if (!('code' in value)) return false;
  return typeof value.code === 'string';
}

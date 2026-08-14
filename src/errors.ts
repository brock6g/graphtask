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

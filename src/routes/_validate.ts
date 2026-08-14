// Route-input validators shared across route modules. `requireIntegerParam`
// guards numeric task/edge ids (named route params, always strings at
// runtime). `num` and `intInRange` narrow unchecked body values with the
// original per-route error messages; the union result keeps "value or error"
// honest — callers check `'error' in r` before reading `.value`.

import type { RequestHandler } from 'express';

export function requireIntegerParam(name: string): RequestHandler {
  return (req, res, next) => {
    const raw = req.params[name];
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      return res
        .status(400)
        .json({ error: `${name} must be a positive integer` });
    }
    next();
  };
}

export type NumResult = { value: number } | { error: string };

export function num(
  value: unknown,
  name: string,
  dflt: number,
  { min, max, integer }: { min?: number; max?: number; integer?: boolean },
): NumResult {
  if (value === undefined || value === null) return { value: dflt };
  if (typeof value !== 'number' || !Number.isFinite(value))
    return { error: `${name} must be a number` };
  if (integer && !Number.isInteger(value))
    return { error: `${name} must be an integer` };
  if (min !== undefined && value < min)
    return { error: `${name} must be >= ${min}` };
  if (max !== undefined && value > max)
    return { error: `${name} must be <= ${max}` };
  return { value };
}

export function intInRange(
  value: unknown,
  name: string,
  [lo, hi]: readonly [number, number],
  dflt: number,
): NumResult {
  if (value === undefined || value === null) return { value: dflt };
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < lo ||
    value > hi
  ) {
    return { error: `${name} must be an integer in [${lo}, ${hi}]` };
  }
  return { value };
}

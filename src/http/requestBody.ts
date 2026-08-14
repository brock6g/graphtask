import type { Request } from 'express';
import { isRecord } from '../value.ts';

export { isRecord };

export function requestBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  return isRecord(body) ? body : {};
}

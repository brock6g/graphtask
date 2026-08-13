// HTTP ingress boundary for JSON request bodies. Express parses JSON into any
// value (object, array, primitive) and types `req.body` as `any`; routes treat
// the body as `unknown` at the first statement and narrow it ONCE here to a
// plain record before their validation reads fields. Non-object bodies become
// the empty record — the pre-migration behavior was `req.body || {}` or
// field-reads of undefined (no route consumes an array/primitive body;
// uploads.js narrows to Buffer itself, selection.js passes objects through to
// selectionState's own sanitizer, which reads the same fields).

import type { Request } from 'express';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requestBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  return isRecord(body) ? body : {};
}

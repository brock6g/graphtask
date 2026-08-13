// THE canonical task merge representation. Tasks store frontmatter (meta) +
// body in a single markdown blob; to do field-level three-way merge, {meta,
// body} is flattened into ONE flat object so mergeFields can resolve
// frontmatter keys and the body as independent fields. `__body__` is a
// non-conventional key chosen to avoid colliding with any meta key.
//
// The routes (single-task PATCH and the batch upsert) share this module; the
// duplicate route-local copies were removed during the TypeScript migration.

import type { TaskMeta } from './markdown.ts';

export const BODY_KEY = '__body__';

// The flat bag: every meta key (values are the JSON model, possibly absent)
// plus the body under BODY_KEY.
export interface TaskFlatFields extends TaskMeta {
  __body__: string;
}

export function flattenTask(meta: TaskMeta, body: string): TaskFlatFields {
  return { ...meta, [BODY_KEY]: body };
}

export function unflattenTask(flat: TaskFlatFields): { meta: TaskMeta; body: string } {
  const { [BODY_KEY]: body, ...meta } = flat;
  return { meta, body: body || '' };
}

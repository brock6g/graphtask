// THE canonical task merge representation. Tasks store frontmatter (meta) +
// body in a single markdown blob; to do field-level three-way merge, {meta,
// body} is flattened into ONE flat object so mergeFields can resolve
// frontmatter keys and the body as independent fields. `__body__` is a
// non-conventional key chosen to avoid colliding with any meta key.
//
// The routes (single-task PATCH and the batch upsert) share this module; the
// duplicate route-local copies were removed during the TypeScript migration.

import type { TaskMeta } from './markdown.ts';
import type { FlatFields } from './merge.ts';

export const BODY_KEY = '__body__';

// The flat bag produced by flattenTask: every meta key (values are the JSON
// model, possibly absent) plus the body under BODY_KEY.
export interface TaskFlatFields extends TaskMeta {
  __body__: string;
}

export function flattenTask(meta: TaskMeta, body: string): TaskFlatFields {
  return { ...meta, [BODY_KEY]: body };
}

// Any plain record is a valid TaskMeta bag (every field optional, arbitrary
// extra keys preserved) — the same stance the markdown YAML boundary takes
// (markdown.ts's isMetaRecord). The merge output is a bag of TaskFlatFields
// values, so the record check is the only assertion needed to re-establish
// the domain contract; `__body__` is narrowed to its string contract.
function isTaskMetaBag(value: unknown): value is TaskMeta {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function unflattenTask(flat: FlatFields): {
  meta: TaskMeta;
  body: string;
} {
  const { [BODY_KEY]: body, ...meta } = isTaskMetaBag(flat) ? flat : {};
  return { meta, body: typeof body === 'string' ? body : '' };
}

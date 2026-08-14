import type { TaskMeta } from './markdown.ts';
import type { FlatFields } from './merge.ts';
import { isRecord } from './value.ts';

export const BODY_KEY = '__body__';

export interface TaskFlatFields extends TaskMeta {
  __body__: string;
}

export function flattenTask(meta: TaskMeta, body: string): TaskFlatFields {
  return { ...meta, [BODY_KEY]: body };
}

function isTaskMetaBag(value: unknown): value is TaskMeta {
  return isRecord(value);
}

export function unflattenTask(flat: FlatFields): {
  meta: TaskMeta;
  body: string;
} {
  const { [BODY_KEY]: body, ...meta } = isTaskMetaBag(flat) ? flat : {};
  return { meta, body: typeof body === 'string' ? body : '' };
}

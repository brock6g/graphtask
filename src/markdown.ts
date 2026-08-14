import YAML from 'yaml';

import { errorMessage } from './errors.ts';
import type { JsonValue } from './db/rows.ts';

const FENCE = '---';

// The metadata bag parsed from a node's YAML frontmatter (and the shape the
// merge/write paths operate on). All known fields are optional — any subset
// may be absent — and explicitly nullable: `null` is the escape-hatch "clear
// this protected key" signal that mergeFields honors, so validation must not
// reject it. Arbitrary extra keys are preserved because task metadata is
// genuinely extensible; their values are the recursive JSON model, plus
// transient Date instances from the YAML layer until applyDefaults
// normalizes them to canonical ISO strings.
export interface TaskMeta {
  title?: string | null;
  description?: string | null;
  status?: string | null;
  'background-image'?: string | null;
  type?: string | null;
  significance?: number | null;
  confidence?: number | null;
  verified_at?: string | null;
  decided_at?: string | null;
  [key: string]: JsonValue | undefined;
}

export function parseMarkdown(text: string): {
  meta: TaskMeta;
  body: string;
  frontmatterError: string | null;
} {
  if (!text || !text.startsWith(FENCE + '\n')) {
    return { meta: {}, body: text || '', frontmatterError: null };
  }

  const end = text.indexOf('\n' + FENCE, FENCE.length);
  if (end === -1) {
    return { meta: {}, body: text, frontmatterError: null };
  }

  const yamlStr = text.slice(FENCE.length + 1, end);
  const body = text.slice(end + FENCE.length + 2); // skip \n---\n

  // `frontmatterError` distinguishes "the YAML failed to parse" (e.g. an
  // unquoted colon in a title) from "valid YAML that simply has no title".
  // Without it both collapse to the misleading "title is required" — callers
  // can surface the real cause instead.
  let meta: TaskMeta;
  let frontmatterError: string | null = null;
  try {
    const parsed: unknown = YAML.parse(yamlStr);
    meta = isMetaRecord(parsed) ? parsed : {};
  } catch (e) {
    meta = {};
    frontmatterError = errorMessage(e);
  }

  return { meta, body, frontmatterError };
}

export function serializeMarkdown(meta: TaskMeta, body: string): string {
  const yamlStr = YAML.stringify(meta).trimEnd();
  const parts = [FENCE, yamlStr, FENCE];
  if (body) {
    parts.push(body);
  } else {
    parts.push('');
  }
  return parts.join('\n');
}

const VALID_STATUSES = ['todo', 'in_progress', 'review', 'done'] as const;

// E15.A2 — node `type` (open string) classification cap. Empty/absent means a
// plain work/knowledge node; the server-recognized special values are
// `reference` (an external citation) and `decision` (E17 — a committed choice
// whose staleness /decisions/at-risk computes from its grounds), but the field
// is intentionally open.
const NODE_TYPE_MAX = 40;

// Accept ISO-8601 date or date-time — the form the skill documents for
// `verified_at`: a YYYY-MM-DD prefix, optional time and zone. The trailing
// Date.parse guard rejects impossible calendar dates (e.g. 2026-13-45) that
// still match the shape, while the regex rejects free text ("tomorrow",
// "not-a-date") and bare numbers that Date.parse would otherwise coerce.
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;
export function isIsoDatetime(v: unknown): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  if (typeof v !== 'string') return false;
  if (!ISO_DATETIME_RE.test(v)) return false;
  return !Number.isNaN(new Date(v).getTime());
}

export function validateMeta(meta: TaskMeta): string | null {
  if (
    !meta.title ||
    typeof meta.title !== 'string' ||
    meta.title.trim() === ''
  ) {
    return 'title is required';
  }
  if (typeof meta.title === 'string' && meta.title.length > 100) {
    return 'title must be 100 characters or less';
  }
  if (
    meta.description !== undefined &&
    typeof meta.description === 'string' &&
    meta.description.length > 200
  ) {
    return 'description must be 200 characters or less';
  }
  if (meta.status && !VALID_STATUSES.some((s) => s === meta.status)) {
    return 'status must be todo, in_progress, review, or done';
  }
  // background-image is an optional URL string. Capped at 500 chars so the
  // frontmatter stays scannable — the bytes themselves live in the uploads
  // table, not in this string.
  const bg = meta['background-image'];
  if (bg !== undefined && bg !== null && bg !== '') {
    if (typeof bg !== 'string') {
      return 'background-image must be a string';
    }
    if (bg.length > 500) {
      return 'background-image must be 500 characters or less';
    }
  }
  // E15.A2 — reserved typed node fields. All optional; validated only WHEN
  // PRESENT (none is required). An explicit `null` is allowed through as the
  // clear / escape-hatch signal: mergeFields treats a defined null as "clear
  // this protected key", so validation must not reject it.
  for (const key of ['significance', 'confidence']) {
    const v = meta[key];
    if (v !== undefined && v !== null) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
        return `${key} must be a number between 0.0 and 1.0`;
      }
    }
  }
  if (meta.verified_at !== undefined && meta.verified_at !== null) {
    if (!isIsoDatetime(meta.verified_at)) {
      return 'verified_at must be an ISO-8601 datetime';
    }
  }
  // E17 — `decided_at`: when a human committed a `type: decision` node. Same
  // shape rules as verified_at; /decisions/at-risk compares each ground's
  // updated_at against it (falling back to the decision's created_at).
  if (meta.decided_at !== undefined && meta.decided_at !== null) {
    if (!isIsoDatetime(meta.decided_at)) {
      return 'decided_at must be an ISO-8601 datetime';
    }
  }
  if (meta.type !== undefined && meta.type !== null) {
    if (typeof meta.type !== 'string') {
      return 'type must be a string';
    }
    if (meta.type.length > NODE_TYPE_MAX) {
      return `type must be ${NODE_TYPE_MAX} characters or less`;
    }
  }
  return null;
}

export function applyDefaults(meta: TaskMeta): TaskMeta {
  const result = { ...meta };
  // YAML parses unquoted scalars by type (e.g. "1" → number, "2026-04-26" →
  // Date). User-facing text fields must be strings for validation and storage.
  if (result.title !== undefined && result.title !== null) {
    result.title = String(result.title);
  }
  if (result.description !== undefined && result.description !== null) {
    result.description = String(result.description);
  }
  if (
    result['background-image'] !== undefined &&
    result['background-image'] !== null
  ) {
    result['background-image'] = String(result['background-image']);
  }
  // E15.A2 reserved fields. `type` is coerced to a string for consistency with
  // the text fields above. `verified_at` is normalized to a canonical ISO
  // string IF the YAML layer handed back a Date object (this build's yaml
  // config returns strings, but normalize defensively so storage stays
  // canonical). significance/confidence stay numbers — left untouched. `null`
  // is preserved on all of them (the explicit clear/escape-hatch must survive
  // to mergeFields).
  if (result.type !== undefined && result.type !== null) {
    result.type = String(result.type);
  }
  // Date instances are not part of the JSON value model, so the YAML-sourced
  // value is widened to unknown and narrowed once here (the only place a Date
  // may legally appear: unvalidated YAML output).
  const verifiedAt: unknown = result.verified_at;
  if (verifiedAt instanceof Date) {
    result.verified_at = verifiedAt.toISOString();
  }
  const decidedAt: unknown = result.decided_at;
  if (decidedAt instanceof Date) {
    result.decided_at = decidedAt.toISOString();
  }
  result.status = result.status || 'todo';
  return result;
}

// The YAML frontmatter boundary produces an unvalidated bag: any plain record
// is a valid TaskMeta (every field is optional). Non-record YAML (a scalar or
// array frontmatter) can never validate as a node, so it degrades to the
// empty bag — the same downstream behavior the loose original had.
function isMetaRecord(value: unknown): value is TaskMeta {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

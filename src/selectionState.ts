// Ephemeral, process-local per-writer selection state. Mirrors presence.ts:
// in-memory only, keyed by graphId then writerId. The SSE layer subscribes
// via `onChange` and fans events out to browser viewers so they can render
// peer outlines and labeled cursors in real time.
//
// Shape per writer:
//   { node_ids: number[], edge_ids: number[],
//     editing: { kind: 'node'|'edge', id: number } | null,
//     cursor_anchor: { kind, id } | null,
//     updated_at: number }
//
// Cleanup: presence.depart fires on Stop hook / sendBeacon / 30-min reaper;
// the wiring in src/app.ts calls clearSelection on every depart so a
// disappearing peer's outlines and cursor wipe within one SSE round-trip.

const RATE_LIMIT_MS = 50;
const MAX_IDS = 500;

export type SelectionAnchorKind = 'node' | 'edge';

export interface SelectionAnchor {
  kind: SelectionAnchorKind;
  id: number;
}

export interface SelectionState {
  node_ids: number[];
  edge_ids: number[];
  editing: SelectionAnchor | null;
  cursor_anchor: SelectionAnchor | null;
  updated_at: number;
}

export type SelectionEventOp = 'changed' | 'cleared';

export type SelectionChangePayload = { writer_id: string } & SelectionState;
export type SelectionClearedPayload = { writer_id: string };

export type SelectionListener = (
  graphId: string,
  op: SelectionEventOp,
  payload: SelectionChangePayload | SelectionClearedPayload,
) => void;

// Pre-validation input contract: values come straight from a request body and
// are narrowed by the sanitizers below before anything is stored.
export interface SelectionInput {
  node_ids?: unknown;
  edge_ids?: unknown;
  editing?: unknown;
  cursor_anchor?: unknown;
}

const state = new Map<string, Map<string, SelectionState>>();
const listeners = new Set<SelectionListener>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function getOrCreateGraph(graphId: string): Map<string, SelectionState> {
  let m = state.get(graphId);
  if (!m) {
    m = new Map();
    state.set(graphId, m);
  }
  return m;
}

function notify(
  graphId: string,
  op: SelectionEventOp,
  payload: SelectionChangePayload | SelectionClearedPayload,
): void {
  for (const fn of listeners) {
    try {
      fn(graphId, op, payload);
    } catch {}
  }
}

function sanitizeIdArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const v of value) {
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n) && Number.isInteger(n) && n > 0) out.push(n);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

function sanitizeAnchor(value: unknown): SelectionAnchor | null {
  if (!isRecord(value)) return null;
  const kind: SelectionAnchorKind | null =
    value.kind === 'edge' ? 'edge' : value.kind === 'node' ? 'node' : null;
  if (!kind) return null;
  const id = typeof value.id === 'number' ? value.id : Number(value.id);
  if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) return null;
  return { kind, id };
}

export function setSelection(
  graphId: string,
  writerId: string,
  payload: SelectionInput | null | undefined,
): SelectionState | null {
  if (!graphId || !writerId) return null;
  const m = getOrCreateGraph(graphId);
  const prev = m.get(writerId);
  const now = Date.now();
  // Cheap guard against rapid-fire updates from the same writer (e.g. shift-
  // selecting a long range fires per-element events). Drop anything closer
  // than RATE_LIMIT_MS to the previous accepted update.
  if (prev && now - prev.updated_at < RATE_LIMIT_MS) return prev;
  const next: SelectionState = {
    node_ids: sanitizeIdArray(payload?.node_ids),
    edge_ids: sanitizeIdArray(payload?.edge_ids),
    editing: sanitizeAnchor(payload?.editing),
    cursor_anchor: sanitizeAnchor(payload?.cursor_anchor),
    updated_at: now,
  };
  m.set(writerId, next);
  notify(graphId, 'changed', { writer_id: writerId, ...next });
  return next;
}

export function clearSelection(graphId: string, writerId: string): boolean {
  const m = state.get(graphId);
  if (!m) return false;
  if (!m.has(writerId)) return false;
  m.delete(writerId);
  if (m.size === 0) state.delete(graphId);
  notify(graphId, 'cleared', { writer_id: writerId });
  return true;
}

export function getSnapshot(graphId: string): SelectionChangePayload[] {
  const m = state.get(graphId);
  if (!m) return [];
  return Array.from(m.entries()).map(([writerId, sel]) => ({
    writer_id: writerId,
    ...sel,
  }));
}

export function onChange(listener: SelectionListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function _resetForTest(): void {
  state.clear();
}

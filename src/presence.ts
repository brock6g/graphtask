// Ephemeral, process-local presence: who is on which graph right now.
// In-memory only — no DB writes. State is keyed by graphId, then by writerId,
// and carries {name, type, owner_user_id, lastSeen, active}. Listeners
// (e.g. the SSE layer) subscribe via `onChange` to broadcast state changes
// to browser viewers. `owner_user_id` is null for anonymous writers; for
// authed humans it's `users.id`; for agent-token writers it's the token's
// `user_id` (i.e. who the agent is acting on behalf of). Clients use it to
// answer "is this agent mine?" for the multi-agent follow filter.
//
// Time semantics: `announce` and `touch` refresh `lastSeen` and mark the
// writer active. A reaper drops anyone older than IDLE_TTL_MS. A separate
// sweep flips writers to inactive once `lastSeen` is older than
// ACTIVE_WINDOW_MS, broadcasting an `idle` event so other viewers can fade
// the avatar. The next announce/touch flips them back and emits `active`.

import type { WriterType } from './writerType.ts';

export const IDLE_TTL_MS = 30 * 60 * 1000;
export const REAPER_INTERVAL_MS = 60 * 1000;
export const ACTIVE_WINDOW_MS = 60 * 1000;
export const ACTIVE_SWEEP_INTERVAL_MS = 15 * 1000;
export const MAX_NAME_LENGTH = 64;
export const MAX_ID_LENGTH = 128;

export interface PresenceWriter {
  id: string;
  name: string;
  type: WriterType;
  owner_user_id: string | null;
  lastSeen: number;
  active: boolean;
}

// One writer can appear on many graphs; one graph can hold many writers. The
// key is the writer id (the same one used by selection state and X-Writer-Id).
export type PresenceEventOp =
  | 'announce'
  | 'rename'
  | 'active'
  | 'idle'
  | 'depart';

export type PresenceListener = (
  graphId: string,
  op: PresenceEventOp,
  writer: PresenceWriter,
) => void;

// Input contract for announce: the browser owns its identity, so values are
// pre-validation (may be absent, null, or an unchecked string straight from
// the request body). The runtime checks below narrow id/name/type before
// anything is stored.
export interface AnnounceInput {
  id?: string | null | undefined;
  name?: string | null | undefined;
  type?: string | null | undefined;
  owner_user_id?: string | null | undefined;
}

const writers = new Map<string, Map<string, PresenceWriter>>();
const listeners = new Set<PresenceListener>();
let reaperHandle: NodeJS.Timeout | null = null;
let activeSweepHandle: NodeJS.Timeout | null = null;

function clampName(name: unknown, fallback: string): string {
  if (typeof name !== 'string') return fallback;
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  return trimmed.length > MAX_NAME_LENGTH
    ? trimmed.slice(0, MAX_NAME_LENGTH)
    : trimmed;
}

function notify(
  graphId: string,
  op: PresenceEventOp,
  writer: PresenceWriter,
): void {
  for (const fn of listeners) {
    try {
      fn(graphId, op, writer);
    } catch {}
  }
}

function getOrCreateGraph(graphId: string): Map<string, PresenceWriter> {
  let m = writers.get(graphId);
  if (!m) {
    m = new Map();
    writers.set(graphId, m);
  }
  return m;
}

export function announce(
  graphId: string,
  input: AnnounceInput = {},
): PresenceWriter | null {
  const { id, name, type, owner_user_id } = input;
  if (!id || typeof id !== 'string' || id.length > MAX_ID_LENGTH) return null;
  const m = getOrCreateGraph(graphId);
  const prev = m.get(id);
  const cleanName = clampName(name, prev?.name ?? 'Anonymous');
  const cleanType: WriterType = type === 'agent' ? 'agent' : 'human';
  const cleanOwner = owner_user_id ?? prev?.owner_user_id ?? null;
  const writer: PresenceWriter = {
    id,
    name: cleanName,
    type: cleanType,
    owner_user_id: cleanOwner,
    lastSeen: Date.now(),
    active: true,
  };
  m.set(id, writer);
  if (!prev) {
    notify(graphId, 'announce', writer);
  } else {
    if (prev.name !== cleanName) notify(graphId, 'rename', writer);
    if (prev.active === false) notify(graphId, 'active', writer);
    // else: silent lastSeen refresh — no UI-visible change
  }
  return writer;
}

// Implicit refresh from an actual write. If the writer is unknown to presence,
// synthesize an announce so a write counts as "I'm here." If known, bump
// lastSeen silently — unless they were idle, in which case re-broadcast as
// active so other viewers un-fade their avatar. Backfills owner_user_id if
// the existing record was anonymous and the writer has since been identified.
export function touch(
  graphId: string,
  writerId: string | null | undefined,
  name: string | null | undefined,
  type: WriterType | null | undefined,
  owner_user_id: string | null | undefined,
): PresenceWriter | null {
  if (!writerId) return null;
  const m = writers.get(graphId);
  const prev = m?.get(writerId);
  if (!prev)
    return announce(graphId, { id: writerId, name, type, owner_user_id });
  prev.lastSeen = Date.now();
  if (owner_user_id != null && prev.owner_user_id == null) {
    prev.owner_user_id = owner_user_id;
  }
  if (prev.active === false) {
    prev.active = true;
    notify(graphId, 'active', prev);
  }
  return prev;
}

export function depart(graphId: string, writerId: string): boolean {
  const m = writers.get(graphId);
  if (!m) return false;
  const writer = m.get(writerId);
  if (!writer) return false;
  m.delete(writerId);
  if (m.size === 0) writers.delete(graphId);
  notify(graphId, 'depart', writer);
  return true;
}

export function getSnapshot(graphId: string): PresenceWriter[] {
  const m = writers.get(graphId);
  if (!m) return [];
  return Array.from(m.values()).map((w) => ({ ...w }));
}

export function onChange(listener: PresenceListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function reapStale(ttlMs: number = IDLE_TTL_MS): void {
  const cutoff = Date.now() - ttlMs;
  for (const [graphId, m] of writers) {
    for (const [writerId, w] of m) {
      if (w.lastSeen < cutoff) {
        m.delete(writerId);
        notify(graphId, 'depart', w);
      }
    }
    if (m.size === 0) writers.delete(graphId);
  }
}

// Flip writers whose lastSeen is older than the active window to inactive,
// emitting one `idle` event per transition. Already-inactive writers are
// skipped. The reaper deals with full removal past IDLE_TTL_MS separately.
export function sweepActive(windowMs: number = ACTIVE_WINDOW_MS): void {
  const cutoff = Date.now() - windowMs;
  for (const [graphId, m] of writers) {
    for (const w of m.values()) {
      if (w.active !== false && w.lastSeen < cutoff) {
        w.active = false;
        notify(graphId, 'idle', w);
      }
    }
  }
}

export function startReaper(
  intervalMs: number = REAPER_INTERVAL_MS,
  ttlMs: number = IDLE_TTL_MS,
): void {
  if (reaperHandle) return;
  reaperHandle = setInterval(() => reapStale(ttlMs), intervalMs);
  reaperHandle.unref?.();
}

export function stopReaper(): void {
  if (reaperHandle) {
    clearInterval(reaperHandle);
    reaperHandle = null;
  }
}

export function startActiveSweep(
  intervalMs: number = ACTIVE_SWEEP_INTERVAL_MS,
  windowMs: number = ACTIVE_WINDOW_MS,
): void {
  if (activeSweepHandle) return;
  activeSweepHandle = setInterval(() => sweepActive(windowMs), intervalMs);
  activeSweepHandle.unref?.();
}

export function stopActiveSweep(): void {
  if (activeSweepHandle) {
    clearInterval(activeSweepHandle);
    activeSweepHandle = null;
  }
}

// Test isolation: clears the per-graph writer state but leaves listeners
// intact. The SSE broadcast listener is registered once at app startup; tests
// that reset state between cases still expect the broadcast wiring to fire.
export function _resetForTest(): void {
  writers.clear();
  stopReaper();
  stopActiveSweep();
}

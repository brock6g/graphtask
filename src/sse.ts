// Server-sent events backed by a single Postgres LISTEN connection.
// Triggers in the schema fire `pg_notify('graph_change', { graph_id, kind,
// op })` on every task/edge insert/update/delete; we fan those out to any
// browser subscribed to that graph's /events endpoint.
import pg from 'pg';
import type { ServerResponse } from 'node:http';

import { resolveConnectionString } from './db/connectionString.ts';
import { errorMessage } from './errors.ts';

const subscribers = new Map<string, Set<ServerResponse>>(); // graphId → Set<Response>
let listenClient: pg.Client | null = null;
let restartPending = false;

// Cap concurrent SSE connections to stay safely below the process fd ceiling
// (10240 on the wafer image). Each connection holds one fd; we leave ~2K for
// Postgres connections, static file handlers, and general HTTP overhead.
// Override with SSE_MAX_CONNECTIONS env var if you raise the OS-level limit.
const MAX_CONNECTIONS = Number(process.env.SSE_MAX_CONNECTIONS) || 8888;
let activeConnections = 0;

export function tryReserveSlot(): boolean {
  if (activeConnections >= MAX_CONNECTIONS) return false;
  activeConnections++;
  return true;
}

export function releaseSlot(): void {
  if (activeConnections > 0) activeConnections--;
}

export function getActiveConnectionCount(): number {
  return activeConnections;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function startListener(): Promise<void> {
  if (listenClient) return;
  const client = new pg.Client({ connectionString: resolveConnectionString() });

  client.on('notification', (msg) => {
    if (msg.channel !== 'graph_change' || !msg.payload) return;
    let payload: unknown;
    try {
      payload = JSON.parse(msg.payload);
    } catch {
      return;
    }
    const rec = isRecord(payload) ? payload : null;
    if (!rec || typeof rec.graph_id !== 'string') return;
    const set = subscribers.get(rec.graph_id);
    if (!set || set.size === 0) return;
    const frame = `data: ${JSON.stringify(rec)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {}
    }
  });

  // Reconnect on any drop. The browser EventSource will also reconnect, so
  // we just need the LISTEN side to come back.
  client.on('error', (err) => {
    console.error('[sse] listen client error:', err.message);
    listenClient = null;
    if (!restartPending) {
      restartPending = true;
      setTimeout(() => {
        restartPending = false;
        startListener().catch((e: unknown) =>
          console.error('[sse] reconnect failed:', errorMessage(e)),
        );
      }, 2000);
    }
  });

  await client.connect();
  await client.query('LISTEN graph_change');
  listenClient = client;
  console.log('[sse] listening on graph_change');
}

export function startSse(): void {
  startListener().catch((err: unknown) => {
    console.error('[sse] failed to start listener:', errorMessage(err));
  });
}

export function subscribe(graphId: string, res: ServerResponse): void {
  let set = subscribers.get(graphId);
  if (!set) {
    set = new Set();
    subscribers.set(graphId, set);
  }
  set.add(res);
}

export function unsubscribe(graphId: string, res: ServerResponse): void {
  const set = subscribers.get(graphId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) subscribers.delete(graphId);
}

// Push a non-Postgres event to every browser subscribed to this graph.
// Used by the presence module (in-memory, not DB-backed) to broadcast
// announce/depart/rename, and by membership-change routes (graph_members
// has no DB trigger). Payload is sent as the JSON body of one SSE frame.
export function broadcastGraphEvent(graphId: string, payload: unknown): void {
  const set = subscribers.get(graphId);
  if (!set || set.size === 0) return;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try {
      res.write(frame);
    } catch {}
  }
}
export { broadcastGraphEvent as broadcastPresence };

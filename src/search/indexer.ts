// Chunk indexer — keeps `task_chunks` in step with `tasks` (graph task #190
// write path). Rides the SAME Postgres trigger the SSE fanout uses: every
// task INSERT/UPDATE/DELETE fires pg_notify('graph_change', {graph_id, kind,
// op, id}), so listening here catches EVERY write path (route PATCH, merge
// resolution, future bulk imports) with zero added request latency — the
// "updated_at trigger" variant #190 sanctioned, already wired.
//
// Shape: a dedup'd queue drained serially. Serial because embedding is the
// bottleneck and (local-onnx) runs on this process's CPU; a per-task SHA check
// at processing time (store.syncTask) makes redundant wakeups cheap. DELETEs
// are ignored — the task_chunks FK CASCADE already cleaned up.
//
// Boot does: probe-embed (resolves the model's dim + warms it) →
// ensureStoreVersion (model/dim index versioning) → LISTEN → backfill. If the
// store is absent (Postgres without pgvector) the indexer logs once and stays
// off; search still answers via the in-memory dense leg.

import pg from 'pg';
import type { Pool } from 'pg';

import { resolveConnectionString } from '../db/connectionString.ts';
import { errorMessage } from '../errors.ts';
import type { EmbeddingProvider } from './types.ts';
import {
  chunkStoreAvailable,
  ensureStoreVersion,
  syncTasks,
  syncAll,
} from './store.ts';

const RECONNECT_DELAY_MS = 2000;

export interface ChunkIndexerOpts {
  pool?: Pool;
  provider?: EmbeddingProvider;
  connectionString?: string;
  log?: (msg: string) => void;
  tasksPerPass?: number;
}

export interface StartOpts {
  listen?: boolean;
  backfill?: boolean;
}

export interface ChunkIndexer {
  enqueue(taskId: number | string): void;
  /** Resolves when the queue is fully drained — deterministic tests. */
  idle(): Promise<void>;
  /** Bring the store online. Returns false (and logs why) when the store
   *  can't run here; throws only on unexpected errors. */
  start(opts?: StartOpts): Promise<boolean>;
  stop(): Promise<void>;
}

export function createChunkIndexer({
  pool,
  provider,
  connectionString,
  log,
  tasksPerPass,
}: ChunkIndexerOpts = {}): ChunkIndexer {
  if (!pool) throw new Error('createChunkIndexer needs a pool');
  if (!provider)
    throw new Error('createChunkIndexer needs an EmbeddingProvider');
  // Narrowed consts so the types reach the nested queue/listener closures.
  const indexPool: Pool = pool;
  const embeddingProvider: EmbeddingProvider = provider;
  const say = log || ((msg: string) => console.log(`[search-index] ${msg}`));
  // How many queued tasks to embed in ONE provider.embed() call (E14.3).
  // Default 1 = one task per call (the original behavior). Operators on
  // parallel/remote embedding backends raise EMBED_TASKS_PER_PASS for
  // throughput; on an in-process CPU backend it makes no difference.
  const perPass = Math.max(1, Number(tasksPerPass) || 1);

  const queue = new Set<number>(); // task ids pending (re)index — Set dedupes bursts
  let draining: Promise<void> | null = null; // in-flight drain promise (also the tests' settle hook)
  let listenClient: pg.Client | null = null;
  let stopped = false;

  function drain(): Promise<void> {
    if (draining) return draining;
    draining = (async () => {
      while (queue.size > 0 && !stopped) {
        // Pull up to perPass ids for one (possibly batched) embed pass.
        const batch: number[] = [];
        for (const id of queue) {
          batch.push(id);
          if (batch.length >= perPass) break;
        }
        for (const id of batch) queue.delete(id);
        try {
          // syncTasks is failure-isolated: it never throws for a single poison
          // task (falls back to per-task), so one bad task can't wedge the
          // queue. We log any per-task failures it reports.
          const results = await syncTasks(indexPool, embeddingProvider, batch);
          for (const r of results) {
            if (r.status === 'failed')
              say(`reindex of task ${r.id} failed — ${r.error}`);
          }
        } catch (err) {
          // Defensive: should not happen, but a surprise must not wedge the queue.
          say(
            `reindex batch [${batch.join(',')}] failed — ${errorMessage(err)}`,
          );
        }
      }
      draining = null;
    })();
    return draining;
  }

  function enqueue(taskId: number | string): void {
    const id = Number(taskId);
    if (!Number.isInteger(id)) return;
    queue.add(id);
    drain();
  }

  async function startListener(): Promise<void> {
    if (listenClient || stopped) return;
    const client = new pg.Client({
      connectionString: connectionString || resolveConnectionString(),
    });

    client.on('notification', (msg) => {
      if (msg.channel !== 'graph_change' || !msg.payload) return;
      let payload: unknown;
      try {
        payload = JSON.parse(msg.payload);
      } catch {
        return;
      }
      const rec = isRecord(payload) ? payload : null;
      // Only task content changes need re-embedding; edge writes don't touch
      // chunk text, and DELETE is handled by the FK CASCADE.
      if (!rec || rec.kind !== 'tasks' || rec.op === 'DELETE') return;
      if (typeof rec.id === 'number' || typeof rec.id === 'string')
        enqueue(rec.id);
    });

    // Same reconnect posture as src/sse.ts: the LISTEN side just needs to come
    // back; anything missed while down is caught by the next boot's backfill
    // (and usually sooner, by the SHA-stale scan being cheap to re-run).
    client.on('error', (err) => {
      say(`listen client error: ${err.message}`);
      listenClient = null;
      if (!stopped)
        setTimeout(() => startListener().catch(() => {}), RECONNECT_DELAY_MS);
    });

    await client.connect();
    await client.query('LISTEN graph_change');
    listenClient = client;
  }

  return {
    enqueue,

    async idle(): Promise<void> {
      while (draining) await draining;
    },

    async start({
      listen = true,
      backfill = true,
    }: StartOpts = {}): Promise<boolean> {
      if (!(await chunkStoreAvailable(indexPool))) {
        say(
          'task_chunks not present (pgvector missing) — dense search will run in-memory',
        );
        return false;
      }
      // Resolve the model's dim (lazily learned by both provider backends) and
      // warm the model before any task waits on it.
      await embeddingProvider.embed(['graphtask index warmup']);
      const { resized } = await ensureStoreVersion(
        indexPool,
        embeddingProvider,
      );
      if (resized)
        say(
          `store re-typed to halfvec(${embeddingProvider.dim}) for ${embeddingProvider.modelId}`,
        );

      if (listen) await startListener();

      if (backfill) {
        const res = await syncAll(indexPool, embeddingProvider, {
          log: (m) => say(`backfill: ${m}`),
        });
        say(
          `backfill done — ${res.indexed} indexed, ${res.skipped} unchanged` +
            (res.failed ? `, ${res.failed} FAILED` : ''),
        );
      }
      return true;
    },

    async stop(): Promise<void> {
      stopped = true;
      queue.clear();
      if (listenClient) {
        const c = listenClient;
        listenClient = null;
        try {
          await c.end();
        } catch {
          /* already closed */
        }
      }
      while (draining) await draining;
    },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export default { createChunkIndexer };

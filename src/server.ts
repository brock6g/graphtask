import app from './app.ts';
import pool, { applySchema } from './db.ts';
import { errorMessage } from './errors.ts';
import { configFromEnv } from './search/config.ts';
import { createEmbeddingProvider } from './search/providers/embedding.ts';
import { createChunkIndexer } from './search/indexer.ts';
import { warmupDefaultService } from './routes/search.ts';

const PORT = Number(process.env.PORT) || 3000;

// Bind host: loopback by default (the gateway-supervised host deployment
// expects it); the Docker image sets HOST=0.0.0.0 so the published port is
// reachable (README's `docker compose up` → http://localhost:3000 contract).
const HOST = process.env.HOST ?? '127.0.0.1';

// Apply (idempotent) schema before accepting connections. Catches schema
// drift on every restart — no more "users table missing" 500s after a
// Phase B deploy that forgot the `psql -f db/schema.sql` step.
try {
  await applySchema(pool);
  console.log('graphtask schema applied');
} catch (err) {
  console.error('graphtask schema apply failed —', errorMessage(err));
  process.exit(1);
}

// Semantic-search indexer (#190 write path): with an embedding backend
// configured, keep task_chunks in step with tasks — LISTEN on the graph_change
// trigger + a boot backfill. Deliberately NOT awaited: model warm-up and the
// first backfill can take seconds and the server must serve immediately
// (lexical search answers regardless; dense fills in as the store catches up).
try {
  const provider = createEmbeddingProvider(
    configFromEnv().providers?.embedding ?? {},
  );
  if (provider) {
    // EMBED_TASKS_PER_PASS (default 1): how many queued tasks to embed in one
    // provider.embed() call. Raise it on parallel/remote embedding backends
    // (GPU, Modal/TEI) for throughput; default 1 is the original behavior and a
    // no-op on the in-process CPU backend. (E14.3)
    const tasksPerPass = Number(process.env.EMBED_TASKS_PER_PASS) || 1;
    const indexer = createChunkIndexer({ pool, provider, tasksPerPass });
    indexer.start().catch((err: unknown) => {
      console.error('[search-index] failed to start —', errorMessage(err));
    });
  }
} catch (err) {
  console.error('[search-index] not started —', errorMessage(err));
}

// Warm the search models off the request path (not awaited — same rationale as
// the indexer above: the server must serve immediately; lexical answers while
// the dense/rerank weights load).
const warmT0 = performance.now();
warmupDefaultService()
  .then(() =>
    console.log(
      `[search-warmup] models warm in ${Math.round(performance.now() - warmT0)}ms`,
    ),
  )
  .catch((err: unknown) =>
    console.error('[search-warmup] failed —', errorMessage(err)),
  );

app.listen(PORT, HOST, () => {
  console.log(`graphtask running on ${HOST}:${PORT}`);
});

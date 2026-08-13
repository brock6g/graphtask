import pg, { type Pool, type PoolClient, type QueryResultRow } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString });
}

// Apply db/schema.sql against the live pool. Schema is idempotent (CREATE
// TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, DO $$ ... IF NOT EXISTS
// guards) so this is safe to run on every server start. Without it, fresh
// deploys or schema changes would silently fail at the first query — which
// is exactly the trap that bit Phase B5d's auth-on rollout.
export async function applySchema(targetPool: Pool): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.join(here, '..', 'db', 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await targetPool.query(sql);
}

// Exported for modules that need their own dedicated connection to the same
// database (the search indexer's LISTEN client; src/sse.ts predates the export
// and keeps its local copy).
export function resolveConnectionString(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const bootstrap = process.env.PG_BOOTSTRAP_URL;
  const dbName = process.env.DATABASE_NAME;
  if (bootstrap && dbName) {
    // Replace the path of PG_BOOTSTRAP_URL with our own DATABASE_NAME.
    const u = new URL(bootstrap);
    u.pathname = `/${dbName}`;
    return u.toString();
  }
  return 'postgresql://postgres@localhost/graphtask';
}

const pool = createPool(resolveConnectionString());

export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export default pool;

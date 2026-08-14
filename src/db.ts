import pg, { type Pool, type PoolClient } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConnectionString } from './db/connectionString.ts';
import type { NoRows } from './db/rows.ts';

export { resolveConnectionString };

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
  await targetPool.query<NoRows>(sql);
}

const pool = createPool(resolveConnectionString());

export async function withTx<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query<NoRows>('BEGIN');
    const result = await fn(client);
    await client.query<NoRows>('COMMIT');
    return result;
  } catch (err) {
    await client.query<NoRows>('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export default pool;

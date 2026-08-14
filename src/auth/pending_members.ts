// Per-email graph invites that resolve into real `graph_members` rows on
// first sign-in. Created when an owner adds someone by email in the Share
// modal who doesn't have an account yet (or whose account exists but we
// don't know that). verifyAuth runs `claimPendingByEmail` after Clerk
// resolves the user, converting any matches.
//
// Email is stored case-folded; matching is always lower-cased.
import pool from '../db.ts';
import type { NoRows, PendingMemberRow } from '../db/rows.ts';
import type { MemberRole } from '../db/rows.ts';

export async function addPending(
  graphId: string,
  emailRaw: unknown,
  role: MemberRole,
): Promise<PendingMemberRow | null> {
  const email = String(emailRaw || '')
    .trim()
    .toLowerCase();
  if (!email) return null;
  const r = await pool.query<PendingMemberRow>(
    `INSERT INTO pending_members (graph_id, email, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (graph_id, email) DO UPDATE SET role = EXCLUDED.role
     RETURNING *`,
    [graphId, email, role],
  );
  return r.rows[0];
}

// Projection for the share-modal pending list — created_at is the only field
// beyond the natural key, so the list query names its columns explicitly.
interface PendingSummary {
  graph_id: string;
  email: string;
  role: MemberRole;
  created_at: Date;
}

export async function listPending(graphId: string): Promise<PendingSummary[]> {
  const r = await pool.query<PendingSummary>(
    `SELECT graph_id, email, role, created_at
       FROM pending_members
      WHERE graph_id = $1
      ORDER BY created_at ASC`,
    [graphId],
  );
  return r.rows;
}

export async function removePending(
  graphId: string,
  emailRaw: unknown,
): Promise<PendingMemberRow | null> {
  const email = String(emailRaw || '')
    .trim()
    .toLowerCase();
  if (!email) return null;
  const r = await pool.query<PendingMemberRow>(
    `DELETE FROM pending_members
      WHERE graph_id = $1 AND email = $2 RETURNING *`,
    [graphId, email],
  );
  return r.rows[0] || null;
}

// Convert every pending row matching this user's email into a real member
// row, in a single transaction. Idempotent on subsequent sign-ins (the
// pending rows are deleted as we convert). Returns the list of converted
// graph_id strings so the caller can log / notify if desired.
export async function claimPendingByEmail(
  userId: string,
  emailRaw: string,
): Promise<string[]> {
  const email = String(emailRaw || '')
    .trim()
    .toLowerCase();
  if (!userId || !email) return [];
  const client = await pool.connect();
  try {
    await client.query<NoRows>('BEGIN');
    const pending = await client.query<{ graph_id: string; role: MemberRole }>(
      `SELECT graph_id, role FROM pending_members WHERE email = $1 FOR UPDATE`,
      [email],
    );
    const claimed: string[] = [];
    for (const row of pending.rows) {
      await client.query<NoRows>(
        `INSERT INTO graph_members (graph_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (graph_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [row.graph_id, userId, row.role],
      );
      await client.query<NoRows>(
        'DELETE FROM pending_members WHERE graph_id = $1 AND email = $2',
        [row.graph_id, email],
      );
      claimed.push(row.graph_id);
    }
    await client.query<NoRows>('COMMIT');
    return claimed;
  } catch (err) {
    await client.query<NoRows>('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

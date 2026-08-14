// Member routes for the Share modal.
//
//   GET   /api/graphs/:gid/members        — list real + pending members
//   POST  /api/graphs/:gid/members        — owner invites by email + role
//   DELETE /api/graphs/:gid/members/:userId         — kick a real member
//   DELETE /api/graphs/:gid/members/pending/:email  — cancel a pending invite
//
// Real members live in `graph_members` (joined with `users` so the UI gets
// display_name + email in one trip). Pending invites live in
// `pending_members` and resolve automatically when the email signs in via
// Clerk — see src/auth/middleware.ts:claimPendingByEmail.
import { Router } from 'express';
import pool from '../db.ts';
import { requireGraph } from '../auth/require.ts';
import { addPending, removePending } from '../auth/pending_members.ts';
import { broadcastGraphEvent } from '../sse.ts';
import { graphContext } from '../http/graphContext.ts';
import { requestBody } from '../http/requestBody.ts';
import type {
  GraphMemberRow,
  MemberRole,
  PendingMemberRow,
} from '../db/rows.ts';

const router = Router({ mergeParams: true });

const ALLOWED_MEMBER_ROLES = ['viewer', 'editor'] as const;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface MemberSummary {
  graph_id: string;
  user_id: string;
  role: MemberRole;
  created_at: Date;
  display_name: string | null;
  email: string | null;
}

// GET: returns { members: [...], pending: [...] } so the UI can render both
// in the same panel. Read-gated — anyone who can see the graph can see who
// else is on it (same as the presence avatar bar already reveals).
router.get('/', requireGraph('read'), async (req, res) => {
  const { graph } = graphContext(req);
  const [members, pending] = await Promise.all([
    pool.query<MemberSummary>(
      `SELECT gm.graph_id, gm.user_id, gm.role, gm.created_at,
              u.display_name, u.email
         FROM graph_members gm
         JOIN users u ON u.id = gm.user_id
        WHERE gm.graph_id = $1
        ORDER BY gm.created_at ASC`,
      [graph.id],
    ),
    pool.query<PendingMemberRow>(
      `SELECT graph_id, email, role, created_at
         FROM pending_members
        WHERE graph_id = $1
        ORDER BY created_at ASC`,
      [graph.id],
    ),
  ]);
  res.json({ members: members.rows, pending: pending.rows });
});

// POST: owner adds someone by email. If the email matches an existing user
// account we promote directly to a member row; otherwise we stash a pending
// row that auto-claims on their next sign-in.
router.post('/', requireGraph('manage'), async (req, res) => {
  const { graph } = graphContext(req);
  const b = requestBody(req);
  const email = String(b.email || '')
    .trim()
    .toLowerCase();
  const role = b.role;
  if (!email || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'valid email is required' });
  }
  if (role !== 'viewer' && role !== 'editor') {
    return res.status(400).json({
      error: `role must be one of ${ALLOWED_MEMBER_ROLES.join(', ')}`,
    });
  }
  if (email === (req.user?.email || '').toLowerCase()) {
    return res
      .status(400)
      .json({ error: "you're already the owner — no need to invite yourself" });
  }

  // Existing user? Promote directly.
  const existing = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE lower(email) = $1 LIMIT 1',
    [email],
  );
  if (existing.rows.length > 0) {
    const userId = existing.rows[0].id;
    const r = await pool.query<GraphMemberRow>(
      `INSERT INTO graph_members (graph_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (graph_id, user_id) DO UPDATE SET role = EXCLUDED.role
       RETURNING *`,
      [graph.id, userId, role],
    );
    // Belt-and-suspenders: if a stale pending row existed for this email,
    // delete it so the listing doesn't show both.
    await removePending(graph.id, email);
    return res.status(201).json({ kind: 'member', member: r.rows[0] });
  }

  // No account yet — stash as pending; claims on first sign-in.
  const pending = await addPending(graph.id, email, role);
  res.status(201).json({ kind: 'pending', pending });
});

// DELETE /:userId — kick a real member. Refuses to drop the owner.
router.delete<{ userId: string }>(
  '/:userId',
  requireGraph('manage'),
  async (req, res) => {
    const { graph } = graphContext(req);
    if (req.params.userId === graph.owner_user_id) {
      return res.status(400).json({ error: 'cannot remove the graph owner' });
    }
    const r = await pool.query<GraphMemberRow>(
      'DELETE FROM graph_members WHERE graph_id = $1 AND user_id = $2 RETURNING *',
      [graph.id, req.params.userId],
    );
    if (r.rows.length === 0)
      return res.status(404).json({ error: 'not a member' });
    // Push an SSE frame so the kicked member's live browser refetches and
    // hits the new 403 path immediately rather than waiting for their next
    // interaction. graph_members has no DB trigger, so notify directly here.
    broadcastGraphEvent(graph.id, {
      graph_id: graph.id,
      kind: 'members',
      op: 'DELETE',
      user_id: req.params.userId,
    });
    res.json({ removed: r.rows[0] });
  },
);

// DELETE /pending/:email — cancel an invite that hasn't been claimed yet.
router.delete<{ email: string }>(
  '/pending/:email',
  requireGraph('manage'),
  async (req, res) => {
    const { graph } = graphContext(req);
    const email = decodeURIComponent(req.params.email || '')
      .trim()
      .toLowerCase();
    const removed = await removePending(graph.id, email);
    if (!removed)
      return res
        .status(404)
        .json({ error: 'no pending invite for that email' });
    res.json({ removed });
  },
);

export default router;

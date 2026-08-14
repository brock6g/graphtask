// /api/me/* — per-user surface area. Currently just agent_tokens CRUD; will
// host other "this user's data" endpoints (preferences, profile) later.
//
// Permission model:
// - GET tokens — any authed request (including via agent token itself). Lets
//   the agent confirm what it's running as.
// - POST / DELETE tokens — only browser sessions. An agent token CANNOT mint
//   new tokens or revoke peers, so a leaked token's blast radius is limited
//   to graph access, not credential escalation.
import { Router } from 'express';
import { createToken, listTokens, revokeToken } from '../auth/agent_tokens.ts';
import { requireUser, requireBrowserUser } from '../auth/require.ts';
import pool from '../db.ts';
import type { NoRows } from '../db/rows.ts';
import { requestBody } from '../http/requestBody.ts';

const router = Router();

const LABEL_MAX = 64;

router.post('/agent_tokens', requireBrowserUser, async (req, res) => {
  // requireBrowserUser already 401/403'd; this narrow is the handler-side proof.
  if (!req.user) return res.status(401).json({ error: 'sign in required' });
  const rawLabel = requestBody(req).label;
  let label: string | null = null;
  if (rawLabel !== undefined && rawLabel !== null) {
    if (typeof rawLabel !== 'string') {
      return res.status(400).json({ error: 'label must be a string' });
    }
    label = rawLabel.trim().slice(0, LABEL_MAX);
    if (label.length === 0) label = null;
  }
  const { token, row } = await createToken(req.user.id, label);
  res.status(201).json({
    token,
    record: {
      id: row.id,
      label: row.label,
      created_at: row.created_at,
      last_used_at: row.last_used_at,
      revoked_at: row.revoked_at,
    },
  });
});

router.get('/agent_tokens', requireUser, async (req, res) => {
  // requireUser already 401'd; this narrow is the handler-side proof.
  if (!req.user) return res.status(401).json({ error: 'sign in required' });
  res.json(await listTokens(req.user.id));
});

router.delete<{ id: string }>(
  '/agent_tokens/:id',
  requireBrowserUser,
  async (req, res) => {
    // requireBrowserUser already 401/403'd; this narrow is the handler-side proof.
    if (!req.user) return res.status(401).json({ error: 'sign in required' });
    const revoked = await revokeToken(req.params.id, req.user.id);
    if (!revoked)
      return res.status(404).json({ error: 'not found or already revoked' });
    res.json(revoked);
  },
);

// Per-user follow preferences. Anons can't store prefs server-side (no
// stable user id) — they use localStorage on the client. So both endpoints
// are sign-in-required for authed users only; the client falls back to
// localStorage when window.gtUser is absent (see public/app.js).
router.get('/prefs', requireUser, async (req, res) => {
  // requireUser already 401'd; this narrow is the handler-side proof.
  if (!req.user) return res.status(401).json({ error: 'sign in required' });
  const r = await pool.query<{ agent_follow_default: boolean }>(
    'SELECT agent_follow_default FROM user_prefs WHERE user_id = $1',
    [req.user.id],
  );
  const agent_follow_default = r.rows[0]?.agent_follow_default ?? true;
  res.json({ agent_follow_default });
});

router.put('/prefs', requireUser, async (req, res) => {
  // requireUser already 401'd; this narrow is the handler-side proof.
  if (!req.user) return res.status(401).json({ error: 'sign in required' });
  const { agent_follow_default } = requestBody(req);
  if (typeof agent_follow_default !== 'boolean') {
    return res
      .status(400)
      .json({ error: 'agent_follow_default must be boolean' });
  }
  await pool.query<NoRows>(
    `INSERT INTO user_prefs (user_id, agent_follow_default, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       agent_follow_default = EXCLUDED.agent_follow_default,
       updated_at = NOW()`,
    [req.user.id, agent_follow_default],
  );
  res.json({ agent_follow_default });
});

export default router;

// /api/graphs/:gid/prefs — per-(user, graph) follow preference for the
// camera-follow toggle. Authed users only (anons use localStorage; see
// public/app.js). Mounted under requireGraph('read'), so any user with read
// access to the graph can read/write their own follow pref for it — even a
// viewer who can't edit the graph itself.
//
// Toggle semantics: PUT writes BOTH the per-graph row AND user_prefs.
// agent_follow_default in a single transaction. The "future graphs default
// to your last toggle" rule lives here; the client never has to make two
// calls. Existing per-graph rows on OTHER graphs are not touched — old
// graphs keep whatever you last set them to.
import { Router } from 'express';
import { withTx } from '../db.ts';
import pool from '../db.ts';
import { requireUser } from '../auth/require.ts';
import type { NoRows } from '../db/rows.ts';
import { requestBody } from '../http/requestBody.ts';

const router = Router({ mergeParams: true });

router.get<{ gid: string }>('/me', requireUser, async (req, res) => {
  // requireUser already 401'd; this narrow is the handler-side proof.
  if (!req.user) return res.status(401).json({ error: 'sign in required' });
  const { gid } = req.params;
  const r = await pool.query<{ agent_follow: boolean }>(
    'SELECT agent_follow FROM user_graph_prefs WHERE user_id = $1 AND graph_id = $2',
    [req.user.id, gid],
  );
  // null = "unset, fall back to default" — caller (client) resolves.
  const agent_follow = r.rows[0]?.agent_follow ?? null;
  res.json({ agent_follow });
});

router.put<{ gid: string }>('/me', requireUser, async (req, res) => {
  // requireUser already 401'd; this narrow is the handler-side proof (as a
  // const so the withTx closure below sees the narrowed type).
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'sign in required' });
  const { gid } = req.params;
  const { agent_follow } = requestBody(req);
  if (typeof agent_follow !== 'boolean') {
    return res.status(400).json({ error: 'agent_follow must be boolean' });
  }
  await withTx(async (client) => {
    await client.query<NoRows>(
      `INSERT INTO user_graph_prefs (user_id, graph_id, agent_follow, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id, graph_id) DO UPDATE SET
         agent_follow = EXCLUDED.agent_follow,
         updated_at = NOW()`,
      [user.id, gid, agent_follow],
    );
    await client.query<NoRows>(
      `INSERT INTO user_prefs (user_id, agent_follow_default, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         agent_follow_default = EXCLUDED.agent_follow_default,
         updated_at = NOW()`,
      [user.id, agent_follow],
    );
  });
  res.json({ agent_follow });
});

export default router;

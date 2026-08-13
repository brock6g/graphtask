import { Router } from 'express';
import * as presence from '../presence.ts';
import { requestBody } from '../http/requestBody.ts';

const router = Router({ mergeParams: true });

// Announce or refresh the requester's presence on this graph. The body's
// {id, name, type} are the source of truth (the browser owns its identity);
// X-Writer-* headers are an alternative path used by the implicit-touch flow
// elsewhere and are ignored here.
router.post<{ gid: string }>('/', (req, res) => {
  const { gid } = req.params;
  const body = requestBody(req);
  const { id } = body;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'id is required' });
  }
  // announce re-sanitizes name/type (clampName, agent-vs-human fallback), so
  // non-strings are narrowed to null here — the same fallback it would apply.
  const writer = presence.announce(gid, {
    id,
    name: typeof body.name === 'string' ? body.name : null,
    type: typeof body.type === 'string' ? body.type : null,
    owner_user_id: req.user?.id ?? null,
  });
  if (!writer) return res.status(400).json({ error: 'invalid writer' });
  res.status(204).end();
});

// Idempotent depart. Returns 204 even if the writer wasn't present so callers
// (sendBeacon on unload, SessionEnd hook) don't have to handle race conditions.
router.delete<{ gid: string; writerId: string }>('/:writerId', (req, res) => {
  const { gid, writerId } = req.params;
  presence.depart(gid, writerId);
  res.status(204).end();
});

router.get<{ gid: string }>('/', (req, res) => {
  const { gid } = req.params;
  res.json(presence.getSnapshot(gid));
});

export default router;

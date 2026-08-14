// /api/graphs/:gid/selection — broadcast a writer's current cytoscape
// selection / open-editor state so other viewers can render colored
// outlines + a labeled cursor for that writer.
//
// State is ephemeral (in-memory in selectionState.ts, mirrors presence.ts).
// Mounted under requireGraph('read') so even viewers can publish their own
// selection — this is purely visual and harmless if a viewer broadcasts.
// Writer id comes from X-Writer-Id (set by writerType middleware); without
// it we 400 the same way the presence route does.
import { Router } from 'express';
import * as selectionState from '../selectionState.ts';

const router = Router({ mergeParams: true });

router.post<{ gid: string }>('/', (req, res) => {
  const writerId = req.writer?.id;
  if (!writerId)
    return res.status(400).json({ error: 'X-Writer-Id is required' });
  const { gid } = req.params;
  // selectionState.setSelection re-sanitizes the payload (id arrays,
  // anchor shapes) and applies a per-writer rate-limit, so we don't need to
  // pre-validate beyond requiring an object body.
  const body: unknown = req.body;
  const payload = body !== null && typeof body === 'object' ? body : {};
  selectionState.setSelection(gid, writerId, payload);
  res.status(204).end();
});

// Idempotent: 204 even if there's nothing to clear, so the browser unload
// path (sendBeacon) doesn't have to handle race conditions.
router.delete<{ gid: string; writerId: string }>('/:writerId', (req, res) => {
  const { gid, writerId } = req.params;
  selectionState.clearSelection(gid, writerId);
  res.status(204).end();
});

router.get<{ gid: string }>('/', (req, res) => {
  const { gid } = req.params;
  res.json(selectionState.getSnapshot(gid));
});

export default router;

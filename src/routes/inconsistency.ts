// E15.B3 — POST /api/graphs/:gid/inconsistencies. Scans the supports/contradicts
// subgraph for unbalanced directed cycles (odd number of `contradicts` edges) —
// the structural signature of a contradiction in the knowledge base. Read-only,
// read-guarded. This is NEVER a write guard (contradictions must always be
// storable) and NEVER auto-resolves; it surfaces tensions for a human to
// adjudicate, like a merge conflict. The cycle math is in src/signedCycles.ts.

import { Router } from 'express';
import pool from '../db.ts';
import { findSignedInconsistencies } from '../signedCycles.ts';
import { requestBody } from '../http/requestBody.ts';
import { intInRange } from './_validate.ts';
import type { EdgePurpose } from '../edgePurpose.ts';

const router = Router({ mergeParams: true });

const DEFAULTS = { maxCycleLen: 6, maxCycles: 50 };
const RANGES = { maxCycleLen: [2, 10] as const, maxCycles: [1, 500] as const };

router.post<{ gid: string }>('/', async (req, res, next) => {
  const b = requestBody(req);
  const { gid } = req.params;

  const mode: 'claim' | 'graph' =
    b.start !== undefined && b.start !== null ? 'claim' : 'graph';
  let start: number | null = null;
  if (mode === 'claim') {
    if (
      typeof b.start !== 'number' ||
      !Number.isInteger(b.start) ||
      b.start <= 0
    ) {
      return res
        .status(400)
        .json({ error: 'start must be a positive integer node id' });
    }
    start = b.start;
  }
  const maxCycleLen = intInRange(
    b.maxCycleLen,
    'maxCycleLen',
    RANGES.maxCycleLen,
    DEFAULTS.maxCycleLen,
  );
  const maxCycles = intInRange(
    b.maxCycles,
    'maxCycles',
    RANGES.maxCycles,
    DEFAULTS.maxCycles,
  );
  if ('error' in maxCycleLen)
    return res.status(400).json({ error: maxCycleLen.error });
  if ('error' in maxCycles)
    return res.status(400).json({ error: maxCycles.error });

  try {
    if (mode === 'claim') {
      const { rows } = await pool.query<{ '?column?': number }>(
        'SELECT 1 FROM tasks WHERE id = $1 AND graph_id = $2',
        [start, gid],
      );
      if (rows.length === 0)
        return res.status(404).json({ error: 'start node not found in graph' });
    }

    // Only the signed edges matter; pull just those (purpose lives on the edge).
    const { rows: edges } = await pool.query<{
      source_id: number;
      target_id: number;
      purpose: EdgePurpose;
    }>(
      `SELECT source_id, target_id, purpose FROM edges
        WHERE graph_id = $1 AND purpose IN ('supports', 'contradicts')`,
      [gid],
    );

    const { inconsistencies, truncated, scanned } = findSignedInconsistencies(
      edges,
      {
        mode,
        start,
        maxCycleLen: maxCycleLen.value,
        maxCycles: maxCycles.value,
      },
    );

    res.json({
      mode,
      start: start ?? undefined,
      inconsistencies,
      truncated,
      scanned,
      params: { maxCycleLen: maxCycleLen.value, maxCycles: maxCycles.value },
    });
  } catch (err) {
    next(err);
  }
});

export default router;

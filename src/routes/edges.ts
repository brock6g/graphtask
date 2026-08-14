import { Router } from 'express';
import type { PoolClient } from 'pg';
import pool, { withTx } from '../db.ts';
import { requireIntegerParam } from './_validate.ts';
import { mergeFields, flattenJsonb, unflattenJsonb } from '../merge.ts';
import type { FlatFields } from '../merge.ts';
import {
  VALID_TYPES,
  EDGE_PURPOSES,
  DEFAULT_PURPOSE,
  purposeToType,
  resolveEdgeKind,
} from '../edgePurpose.ts';
import type { EdgePurpose, EdgeType } from '../edgePurpose.ts';
import { isErrorWithCode } from '../errors.ts';
import { isRecord, requestBody } from '../http/requestBody.ts';
import type { EdgeRow, NoRows } from '../db/rows.ts';

// Re-export the pure derivation helpers so existing importers (batch.ts, tests)
// can keep pulling them from the edges route module.
export {
  VALID_TYPES,
  EDGE_PURPOSES,
  DEFAULT_PURPOSE,
  purposeToType,
  resolveEdgeKind,
};

const router = Router({ mergeParams: true });
const validateId = requireIntegerParam('id');

// Shape edges use for OCC merge: top-level scalar fields + meta keys
// flattened to `meta.<key>` so concurrent edits to different meta keys
// (e.g. one writer touches color, the other touches curve) merge cleanly.
// Keyed on `purpose` (canonical), NOT `type` — `type` is re-derived after the
// merge so two writers can't disagree on the derived value.
//
// The input side is intentionally permissive: a full DB row (EdgeRow) or a
// flat bag (client base views, writer rows) — flattenEdge reads only the four
// merge fields, and their values are unchecked at this boundary.
export type EdgeMergeInput = FlatFields | EdgeRow;

export function flattenEdge(row: EdgeMergeInput): FlatFields {
  return flattenJsonb(
    {
      source_id: row.source_id,
      target_id: row.target_id,
      purpose: row.purpose ?? DEFAULT_PURPOSE,
      meta: row.meta || {},
    },
    'meta',
  );
}

// The merged row after a three-way merge: endpoints stay unchecked (they flow
// straight into SQL), purpose is re-validated as one of the four literals, and
// type is re-derived so the structural column can never disagree with purpose.
export type EdgeMergeResult = {
  source_id: unknown;
  target_id: unknown;
  purpose: EdgePurpose;
  type: EdgeType;
  meta: unknown;
};

// The writer's intended row before any merge: purpose is canonical and
// `type` is re-derived by unflattenEdge after the merge, so the writer row
// carries no structural type of its own.
export type EdgeWriterRow = {
  source_id: unknown;
  target_id: unknown;
  purpose: EdgePurpose;
  meta: unknown;
};

export function unflattenEdge(flat: FlatFields): EdgeMergeResult {
  const out = unflattenJsonb(flat, 'meta');
  const purpose: EdgePurpose = isEdgePurposeValue(out.purpose)
    ? out.purpose
    : DEFAULT_PURPOSE;
  return {
    source_id: out.source_id,
    target_id: out.target_id,
    purpose,
    type: purposeToType(purpose),
    meta: out.meta || {},
  };
}

const MAX_CURVE = 500;
const MIN_WEIGHT = 0.1;
const MAX_WEIGHT = 0.9;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

class CycleError extends Error {
  // Tagging index for /bulk: which input edge tripped the cycle check.
  failedAt?: number;
  constructor(message: string) {
    super(message);
    this.name = 'CycleError';
  }
}

class CrossGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrossGraphError';
  }
}

export function normalizeMeta(
  raw: unknown = {},
): { error: string } | { meta: Record<string, unknown> } {
  if (!isRecord(raw)) {
    return { error: 'meta must be an object' };
  }
  const meta: Record<string, unknown> = {};
  if (raw.curve !== undefined && raw.curve !== null && raw.curve !== '') {
    let distance: number, weight: number;
    if (isRecord(raw.curve)) {
      // Canonical form: { distance, weight } — distance is the perpendicular
      // offset (legacy "curve"); weight is the bezier control-point position
      // along the edge (0..1, 0.5 = midpoint).
      distance = Number(raw.curve.distance);
      weight = raw.curve.weight === undefined ? 0.5 : Number(raw.curve.weight);
    } else {
      // Legacy: a bare number meant perpendicular offset with weight=0.5.
      distance = Number(raw.curve);
      weight = 0.5;
    }
    if (!Number.isFinite(distance) || Math.abs(distance) > MAX_CURVE) {
      return {
        error: `curve.distance must be a number between -${MAX_CURVE} and ${MAX_CURVE}`,
      };
    }
    if (
      !Number.isFinite(weight) ||
      weight < MIN_WEIGHT ||
      weight > MAX_WEIGHT
    ) {
      return {
        error: `curve.weight must be a number between ${MIN_WEIGHT} and ${MAX_WEIGHT}`,
      };
    }
    meta.curve = {
      distance: Math.round(distance * 100) / 100,
      weight: Math.round(weight * 1000) / 1000,
    };
  }
  if (raw.color !== undefined && raw.color !== null && raw.color !== '') {
    const color = String(raw.color).trim();
    if (!HEX_COLOR.test(color)) {
      return { error: 'color must be a 6-digit hex value' };
    }
    meta.color = color;
  }
  return { meta };
}

function isEdgePurposeValue(value: unknown): value is EdgePurpose {
  return typeof value === 'string' && EDGE_PURPOSES.some((p) => p === value);
}

// Verify both endpoints exist and belong to this graph. Done inside the same
// txn as the cycle check so a concurrent task move can't slip past us. The
// endpoint values are unchecked request/merge data; the SQL casts them.
async function assertEndpointsInGraph(
  client: PoolClient,
  gid: string,
  sourceId: unknown,
  targetId: unknown,
): Promise<void> {
  const r = await client.query<{ id: number }>(
    `SELECT id FROM tasks WHERE id = ANY($1::int[]) AND graph_id = $2`,
    [[sourceId, targetId], gid],
  );
  if (r.rows.length !== 2) {
    throw new CrossGraphError(
      'source and target must both exist in this graph',
    );
  }
}

router.post<{ gid: string }>('/', async (req, res) => {
  const { gid } = req.params;
  const body = requestBody(req);
  const source_id = body.source_id;
  const target_id = body.target_id;
  const normalizedMeta = normalizeMeta(body.meta || {});
  if ('error' in normalizedMeta)
    return res.status(400).json({ error: normalizedMeta.error });

  if (!source_id)
    return res.status(400).json({ error: 'source_id is required' });
  if (!target_id)
    return res.status(400).json({ error: 'target_id is required' });
  const kind = resolveEdgeKind(body);
  if ('error' in kind) return res.status(400).json({ error: kind.error });
  const { purpose, type } = kind;
  if (source_id === target_id)
    return res
      .status(400)
      .json({ error: 'source and target must be different' });

  try {
    const row = await withTx(async (client) => {
      // Serialize concurrent edge writers in this graph so the cycle check below
      // can't be raced. Reads still proceed (SHARE ROW EXCLUSIVE allows SELECT).
      await client.query<NoRows>(
        'LOCK TABLE edges IN SHARE ROW EXCLUSIVE MODE',
      );
      await assertEndpointsInGraph(client, gid, source_id, target_id);

      if (type === 'dependency') {
        const cycle = await client.query<{ 1: number }>(
          `WITH RECURSIVE chain AS (
            SELECT target_id AS node FROM edges
            WHERE source_id = $1 AND type = 'dependency' AND graph_id = $3
            UNION
            SELECT e.target_id FROM edges e
            JOIN chain c ON e.source_id = c.node
            WHERE e.type = 'dependency' AND e.graph_id = $3
          )
          SELECT 1 FROM chain WHERE node = $2 LIMIT 1`,
          [target_id, source_id, gid],
        );
        if (cycle.rows.length > 0)
          throw new CycleError('adding this edge would create a cycle');
      }

      const result = await client.query<EdgeRow>(
        `INSERT INTO edges (graph_id, source_id, target_id, type, purpose, meta, last_modified_by, last_modified_by_user)
         VALUES ($1, $2, $3, $4::edge_type, $5, $6, $7, $8) RETURNING *`,
        [
          gid,
          source_id,
          target_id,
          type,
          purpose,
          JSON.stringify(normalizedMeta.meta),
          req.writerType,
          req.user?.id ?? null,
        ],
      );
      return result.rows[0];
    });
    res.status(201).json(row);
  } catch (err) {
    if (err instanceof CycleError)
      return res.status(400).json({ error: err.message });
    if (err instanceof CrossGraphError)
      return res.status(400).json({ error: err.message });
    if (isErrorWithCode(err) && err.code === '23505')
      return res.status(409).json({ error: 'edge already exists' });
    if (isErrorWithCode(err) && err.code === '23503')
      return res.status(400).json({ error: 'referenced task does not exist' });
    if (isErrorWithCode(err) && err.code === '23514')
      return res.status(400).json({ error: 'invalid edge' });
    throw err;
  }
});

// Transactional bulk-insert. Either every edge in the batch lands or none —
// the agent's mental model is "I either got my whole DAG wired or nothing
// happened, retry." Validates input shape up front; runs cycle detection
// once after all rows are inserted so multi-edge cycles (A→B + B→A in the
// same call) are caught.
router.post<{ gid: string }>('/bulk', async (req, res) => {
  const { gid } = req.params;
  const body = requestBody(req);
  const list = body.edges;
  if (!Array.isArray(list)) {
    return res.status(400).json({ error: 'edges must be an array' });
  }
  if (list.length === 0) {
    return res.status(400).json({ error: 'edges must not be empty' });
  }
  if (list.length > 500) {
    return res
      .status(400)
      .json({ error: 'edges must be 500 or fewer per call' });
  }

  // Pre-validate every spec so we can fail fast with the offending index.
  const normalized: {
    source_id: number;
    target_id: number;
    type: EdgeType;
    purpose: EdgePurpose;
    meta: Record<string, unknown>;
  }[] = [];
  for (let i = 0; i < list.length; i++) {
    const spec = isRecord(list[i]) ? list[i] : {};
    const source_id = spec.source_id;
    const target_id = spec.target_id;
    if (typeof source_id !== 'number' || !Number.isInteger(source_id))
      return res
        .status(400)
        .json({ error: 'source_id must be an integer', failedAt: i });
    if (typeof target_id !== 'number' || !Number.isInteger(target_id))
      return res
        .status(400)
        .json({ error: 'target_id must be an integer', failedAt: i });
    const kind = resolveEdgeKind(spec);
    if ('error' in kind)
      return res.status(400).json({ error: kind.error, failedAt: i });
    if (source_id === target_id)
      return res
        .status(400)
        .json({ error: 'source and target must be different', failedAt: i });
    const normMeta = normalizeMeta(spec.meta || {});
    if ('error' in normMeta)
      return res.status(400).json({ error: normMeta.error, failedAt: i });
    normalized.push({
      source_id,
      target_id,
      type: kind.type,
      purpose: kind.purpose,
      meta: normMeta.meta,
    });
  }

  let insertFailedAt: number | undefined;
  try {
    const rows = await withTx(async (client) => {
      await client.query<NoRows>(
        'LOCK TABLE edges IN SHARE ROW EXCLUSIVE MODE',
      );

      // Verify every referenced task belongs to this graph in one shot.
      const allTaskIds = [
        ...new Set(normalized.flatMap((e) => [e.source_id, e.target_id])),
      ];
      const taskCheck = await client.query<{ id: number }>(
        `SELECT id FROM tasks WHERE id = ANY($1::int[]) AND graph_id = $2`,
        [allTaskIds, gid],
      );
      if (taskCheck.rows.length !== allTaskIds.length) {
        throw new CrossGraphError(
          'one or more endpoints are not tasks in this graph',
        );
      }

      // Insert all edges. Tag failures with the input index so the client
      // can report which edge tripped a duplicate / FK violation.
      const inserted: EdgeRow[] = [];
      for (let i = 0; i < normalized.length; i++) {
        const e = normalized[i];
        try {
          const r = await client.query<EdgeRow>(
            `INSERT INTO edges (graph_id, source_id, target_id, type, purpose, meta, last_modified_by, last_modified_by_user)
             VALUES ($1, $2, $3, $4::edge_type, $5, $6, $7, $8) RETURNING *`,
            [
              gid,
              e.source_id,
              e.target_id,
              e.type,
              e.purpose,
              JSON.stringify(e.meta),
              req.writerType,
              req.user?.id ?? null,
            ],
          );
          inserted.push(r.rows[0]);
        } catch (err) {
          insertFailedAt = i;
          throw err;
        }
      }

      // Cycle check after all rows are in place. For any cycle through
      // these new edges, at least one of them must close a loop, so
      // running the per-edge check on each new dep edge catches all cases
      // including A→B + B→A in the same batch.
      for (let i = 0; i < inserted.length; i++) {
        const row = inserted[i];
        if (row.type !== 'dependency') continue;
        const cycle = await client.query<{ 1: number }>(
          `WITH RECURSIVE chain AS (
            SELECT target_id AS node FROM edges
            WHERE source_id = $1 AND type = 'dependency' AND graph_id = $3
            UNION
            SELECT e.target_id FROM edges e
            JOIN chain c ON e.source_id = c.node
            WHERE e.type = 'dependency' AND e.graph_id = $3
          )
          SELECT 1 FROM chain WHERE node = $2 LIMIT 1`,
          [row.target_id, row.source_id, gid],
        );
        if (cycle.rows.length > 0) {
          const err = new CycleError('bulk insert would create a cycle');
          err.failedAt = i;
          throw err;
        }
      }

      return inserted;
    });
    res.status(201).json({ edges: rows });
  } catch (err) {
    const failedAt = err instanceof CycleError ? err.failedAt : insertFailedAt;
    const respond = (status: number, message: string) => {
      const out: { error: string; failedAt?: number } = { error: message };
      if (failedAt !== undefined) out.failedAt = failedAt;
      return res.status(status).json(out);
    };
    if (err instanceof CycleError) return respond(400, err.message);
    if (err instanceof CrossGraphError) return respond(400, err.message);
    if (isErrorWithCode(err) && err.code === '23505')
      return respond(409, 'edge already exists between these nodes');
    if (isErrorWithCode(err) && err.code === '23503')
      return respond(400, 'referenced task does not exist');
    if (isErrorWithCode(err) && err.code === '23514')
      return respond(400, 'invalid edge');
    throw err;
  }
});

router.get<{ gid: string }>('/', async (req, res) => {
  const { gid } = req.params;
  const result = await pool.query<EdgeRow>(
    'SELECT * FROM edges WHERE graph_id = $1 ORDER BY created_at DESC',
    [gid],
  );
  res.json(result.rows);
});

router.patch<{ gid: string; id: string }>(
  '/:id',
  validateId,
  async (req, res) => {
    const { gid, id } = req.params;
    const body = requestBody(req);
    const source_id = body.source_id;
    const target_id = body.target_id;
    const base_version = body.base_version;
    const base_row = body.base_row;

    // Resolve the writer's intended purpose: `purpose` when given, else undefined
    // = "not changing the purpose" → inherit it from the base row in writerRow
    // below. `type` is no longer accepted as input.
    let writerPurpose: EdgePurpose | undefined;
    const purposeVal = body.purpose;
    if (purposeVal !== undefined && purposeVal !== null) {
      if (!isEdgePurposeValue(purposeVal))
        return res.status(400).json({
          error:
            "purpose must be one of 'required for', 'supports', 'contradicts', 'related to'",
        });
      writerPurpose = purposeVal;
    }

    const current = await pool.query<
      EdgeRow & { graph_owner_user_id: string | null }
    >(
      `SELECT e.*, g.owner_user_id AS graph_owner_user_id
       FROM edges e
       JOIN graphs g ON g.id = e.graph_id
      WHERE e.id = $1 AND e.graph_id = $2`,
      [id, gid],
    );
    if (current.rows.length === 0)
      return res.status(410).json({ error: 'edge no longer exists' });
    const existing = current.rows[0];

    // The writer's "base view" — the row state they think they're editing
    // against. Used both as the diff base for the merge and as the source of
    // truth for fields the writer didn't mention in this PATCH. Falls back to
    // the current row when the client hasn't opted in to OCC.
    const base: FlatFields = isRecord(base_row) ? base_row : { ...existing };
    const basePurpose: EdgePurpose = isEdgePurposeValue(base.purpose)
      ? base.purpose
      : DEFAULT_PURPOSE;

    // Build the writer's intended full row: their base view with the partial
    // changes applied. Meta is a shallow merge so writers can patch individual
    // keys (color, curve) without overwriting the rest.
    let writerMeta: Record<string, unknown> = {
      ...(isRecord(base.meta) ? base.meta : {}),
    };
    const metaPatch = body.meta;
    if (metaPatch !== undefined) {
      const normalizedMeta = normalizeMeta(metaPatch);
      if ('error' in normalizedMeta)
        return res.status(400).json({ error: normalizedMeta.error });
      writerMeta = { ...writerMeta, ...normalizedMeta.meta };
      if (isRecord(metaPatch) && metaPatch.curve === null)
        delete writerMeta.curve;
      if (isRecord(metaPatch) && metaPatch.color === null)
        delete writerMeta.color;
    }
    const writerRow: EdgeWriterRow = {
      source_id: source_id !== undefined ? source_id : base.source_id,
      target_id: target_id !== undefined ? target_id : base.target_id,
      purpose: writerPurpose !== undefined ? writerPurpose : basePurpose,
      meta: writerMeta,
    };

    // Three-way merge runs only when the client opted in (sent base_row +
    // base_version) AND a concurrent write has happened. Without those, fall
    // back to the writer's row directly (backward compat for older clients
    // and for paths that don't carry OCC fields yet).
    let finalRow: EdgeMergeResult | EdgeWriterRow;
    if (
      base_row &&
      base_version !== undefined &&
      base_version !== existing.version
    ) {
      const { merged } = mergeFields(
        flattenEdge(base),
        flattenEdge(writerRow),
        flattenEdge(existing),
        {
          writerType: req.writerType,
          currentWriterType: existing.last_modified_by,
          writerOwnerId: req.user?.id ?? null,
          currentOwnerId: existing.last_modified_by_user ?? null,
          graphOwnerId: existing.graph_owner_user_id ?? null,
          // UI-managed edge keys: hover-handle drag writes `meta.curve`,
          // palette writes `meta.color`. Agents that PATCH edges without
          // those keys (typical when rewiring source/target/type) would
          // otherwise wipe user bezier shaping and color.
          protectedFromAgentRemoval: ['meta.color', 'meta.curve'],
        },
      );
      finalRow = unflattenEdge(merged);
    } else {
      finalRow = writerRow;
    }

    const newSource = finalRow.source_id;
    const newTarget = finalRow.target_id;
    const newPurpose = finalRow.purpose;
    const newType = purposeToType(newPurpose);
    const newMeta = finalRow.meta;

    if (newSource === newTarget)
      return res
        .status(400)
        .json({ error: 'source and target must be different' });

    try {
      const row = await withTx(async (client) => {
        await client.query<NoRows>(
          'LOCK TABLE edges IN SHARE ROW EXCLUSIVE MODE',
        );
        await assertEndpointsInGraph(client, gid, newSource, newTarget);

        if (newType === 'dependency') {
          const cycle = await client.query<{ 1: number }>(
            `WITH RECURSIVE chain AS (
            SELECT target_id AS node FROM edges
            WHERE source_id = $1 AND type = 'dependency' AND id <> $3 AND graph_id = $4
            UNION
            SELECT e.target_id FROM edges e
            JOIN chain c ON e.source_id = c.node
            WHERE e.type = 'dependency' AND e.id <> $3 AND e.graph_id = $4
          )
          SELECT 1 FROM chain WHERE node = $2 LIMIT 1`,
            [newTarget, newSource, id, gid],
          );
          if (cycle.rows.length > 0)
            throw new CycleError('change would create a cycle');
        }

        const result = await client.query<EdgeRow>(
          `UPDATE edges
            SET source_id = $1,
                target_id = $2,
                type = $3::edge_type,
                purpose = $4,
                meta = $5,
                version = version + 1,
                last_modified_by = $6,
                last_modified_by_user = $7
          WHERE id = $8 AND graph_id = $9
        RETURNING *`,
          [
            newSource,
            newTarget,
            newType,
            newPurpose,
            JSON.stringify(newMeta),
            req.writerType,
            req.user?.id ?? null,
            id,
            gid,
          ],
        );
        return result.rows[0];
      });
      res.json(row);
    } catch (err) {
      if (err instanceof CycleError)
        return res.status(400).json({ error: err.message });
      if (err instanceof CrossGraphError)
        return res.status(400).json({ error: err.message });
      if (isErrorWithCode(err) && err.code === '23505')
        return res
          .status(409)
          .json({ error: 'edge already exists between these nodes' });
      if (isErrorWithCode(err) && err.code === '23503')
        return res
          .status(400)
          .json({ error: 'referenced task does not exist' });
      if (isErrorWithCode(err) && err.code === '23514')
        return res.status(400).json({ error: 'invalid edge' });
      throw err;
    }
  },
);

router.delete<{ gid: string; id: string }>(
  '/:id',
  validateId,
  async (req, res) => {
    const { gid, id } = req.params;
    const result = await pool.query<{ id: number }>(
      'DELETE FROM edges WHERE id = $1 AND graph_id = $2 RETURNING id',
      [id, gid],
    );
    if (result.rows.length === 0)
      return res.status(404).json({ error: 'not found' });
    res.json({ deleted: result.rows[0].id });
  },
);

export default router;

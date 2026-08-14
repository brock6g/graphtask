// POST /api/graphs/:gid/context — the context-pack / neighborhood endpoint
// (E13, graph #457; spec finalized on #458). The cohesive knowledge-base move:
// one call returns a query- OR node-seeded k-hop `related` subgraph WITH bodies,
// so the agent gets the local neighborhood in a single round-trip instead of
// search → /graph → N body fetches. /search and /graph stay as the composable
// primitives; this sits ON TOP of them.
//
// Mounted under requireGraph('read') in app.js (mirrors /search): it READS the
// graph and never mutates, so a viewer can call it. The query-seeded path reuses
// the ONE pooled SearchService (serviceForRequest) so we never
// load a second ONNX copy into the serving process (#436 OOM incident).
//
// The selection algorithm is pure (search/contextPack.ts) — this router is the
// IO shell: validate the body, resolve seeds (search or explicit), load edges,
// run buildNeighborhood, hydrate bodies. Defaults (hops/maxNodes/alpha) match
// the spec and are tuned against the data in #463.

import { Router } from 'express';
import pool from '../db.ts';
import { parseMarkdown } from '../markdown.ts';
import type { TaskMeta } from '../markdown.ts';
import { EDGE_TYPES } from '../search/types.ts';
import type { EdgeType } from '../edgePurpose.ts';
import { buildNeighborhood } from '../search/contextPack.ts';
import type { InducedEdge } from '../search/contextPack.ts';
import type { Candidate } from '../search/types.ts';
import type { SearchService } from '../search/service.ts';
import { serviceForRequest } from './search.ts';
import { compileFilter } from '../metaFilter.ts';
import { isRecord } from '../http/requestBody.ts';
import { intInRange } from './_validate.ts';

const router = Router({ mergeParams: true });

// Defaults + ranges (spec #458, tuned in #463). The #463 sweep on the stock
// graph chose hops=2, maxNodes=30, alpha=0.5: that operating point clears the
// multi-hop bar (gap-closure 0.625 >= 0.60) with no direct regression, and
// alpha=0.5 (proximity-leaning) beat relevance-leaning since the bridge nodes
// are structurally close but not lexically relevant. Ranges are guardrails so a
// request can't ask the box to dump the world.
const DEFAULTS = {
  hops: 2,
  maxNodes: 30,
  maxBodyChars: 1500,
  seedTopK: 3,
  alpha: 0.5,
};
const INT_RANGES = {
  hops: [1, 3],
  maxNodes: [1, 100],
  maxBodyChars: [0, 20000],
  seedTopK: [1, 20],
} as const;

// The validated request model — one narrow pass over the raw body, then the
// handler reads only these fields.
interface ContextInput {
  query: string | null;
  seeds: number[];
  edgeTypes: EdgeType[] | null;
  hops: number;
  maxNodes: number;
  maxBodyChars: number;
  seedTopK: number;
  alpha: number;
  filter: unknown;
  match: (meta: Record<string, unknown>) => boolean;
  config: unknown;
}

const EDGE_TYPES_ERROR = `edgeTypes must be null or a non-empty subset of ${JSON.stringify(EDGE_TYPES)}`;

function isEdgeType(v: unknown): v is EdgeType {
  return typeof v === 'string' && EDGE_TYPES.some((t) => t === v);
}

function validateBody(
  body: unknown,
): { error: string } | { value: ContextInput } {
  const b = isRecord(body) ? body : {};
  const out: ContextInput = {
    query: null,
    seeds: [],
    edgeTypes: null,
    hops: DEFAULTS.hops,
    maxNodes: DEFAULTS.maxNodes,
    maxBodyChars: DEFAULTS.maxBodyChars,
    seedTopK: DEFAULTS.seedTopK,
    alpha: DEFAULTS.alpha,
    filter: null,
    match: () => true,
    config: undefined,
  };

  const query =
    typeof b.query === 'string' && b.query.trim() !== '' ? b.query : null;
  const hasSeeds = Array.isArray(b.seeds) && b.seeds.length > 0;
  if (query === null && !hasSeeds)
    return { error: 'query or seeds is required' };
  out.query = query;

  if (b.seeds !== undefined && b.seeds !== null) {
    if (!Array.isArray(b.seeds))
      return { error: 'seeds must be an array of node ids' };
    const seeds: number[] = [];
    for (const s of b.seeds) {
      if (typeof s !== 'number' || !Number.isInteger(s) || s <= 0) {
        return { error: 'seeds must be positive integer node ids' };
      }
      seeds.push(s);
    }
    out.seeds = seeds;
  } else {
    out.seeds = [];
  }

  // edgeTypes: undefined → default ['related']; null → all types; array → subset.
  if (b.edgeTypes === undefined) {
    out.edgeTypes = ['related'];
  } else if (b.edgeTypes === null) {
    out.edgeTypes = null;
  } else if (Array.isArray(b.edgeTypes) && b.edgeTypes.length > 0) {
    const valid = b.edgeTypes.filter(isEdgeType);
    if (valid.length !== b.edgeTypes.length) {
      return { error: EDGE_TYPES_ERROR };
    }
    out.edgeTypes = [...new Set(valid)];
  } else {
    return { error: EDGE_TYPES_ERROR };
  }

  for (const name of [
    'hops',
    'maxNodes',
    'maxBodyChars',
    'seedTopK',
  ] as const) {
    const r = intInRange(b[name], name, INT_RANGES[name], DEFAULTS[name]);
    if ('error' in r) return { error: r.error };
    out[name] = r.value;
  }

  // alpha is a tuning dial (#463), not a public guardrail — accept [0,1].
  if (b.alpha === undefined || b.alpha === null) {
    out.alpha = DEFAULTS.alpha;
  } else if (typeof b.alpha !== 'number' || b.alpha < 0 || b.alpha > 1) {
    return { error: 'alpha must be a number in [0, 1]' };
  } else {
    out.alpha = b.alpha;
  }

  // E15.B1 — optional metadata filter applied at OUTPUT (never traversal).
  out.filter = b.filter ?? null;
  const compiled = compileFilter(out.filter);
  if ('error' in compiled)
    return { error: `invalid filter: ${compiled.error}` };
  out.match = compiled.match;

  out.config = b.config;
  return { value: out };
}

// E15.B1 bridge rule. A non-matching node is RETAINED (as a marked bridge) when
// it sits on a corridor between two matching nodes — i.e. its connected
// component of non-matching nodes touches ≥2 distinct matching nodes. Dangling
// non-matching appendages (≤1 matching neighbor) are dropped. This keeps the
// filter from severing connectivity between high-confidence nodes that are only
// linked through a low-confidence intermediate.
function findBridges(
  ids: number[],
  edges: InducedEdge[],
  matchSet: Set<number>,
): Set<number> {
  const adj = new Map<number, Set<number>>();
  const link = (a: number, b: number) => {
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a)?.add(b);
  };
  for (const e of edges) {
    link(e.source, e.target);
    link(e.target, e.source);
  }
  const nonMatch = ids.filter((id) => !matchSet.has(id));
  const seen = new Set<number>();
  const bridges = new Set<number>();
  for (const startNode of nonMatch) {
    if (seen.has(startNode)) continue;
    const comp: number[] = [];
    const matchingNeighbors = new Set<number>();
    const stack = [startNode];
    seen.add(startNode);
    while (stack.length) {
      const u = stack.pop();
      if (u === undefined) break;
      comp.push(u);
      for (const v of adj.get(u) || []) {
        if (matchSet.has(v)) matchingNeighbors.add(v);
        else if (!seen.has(v)) {
          seen.add(v);
          stack.push(v);
        }
      }
    }
    if (matchingNeighbors.size >= 2) for (const id of comp) bridges.add(id);
  }
  return bridges;
}

// The emitted node shape; bodyTruncated/meta/bridge appear only on the paths
// that produce them.
interface ContextNode {
  id: number;
  title: string;
  status: string;
  dist: number | null;
  body: string;
  bodyTruncated?: boolean;
  meta?: TaskMeta;
  bridge?: boolean;
}

router.post<{ gid: string }>('/', async (req, res, next) => {
  const { gid } = req.params;
  const parsed = validateBody(req.body);
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });
  const p = parsed.value;

  const t0 = Date.now();
  const timings: Record<string, number> = {};

  // 1. Resolve seeds + relevance signal.
  const relevanceRank = new Map<number, number>();
  let seeds = p.seeds;
  if (p.query) {
    let service: SearchService;
    try {
      // Same merge rule as /search: a partial config normalizes over the
      // DEPLOYED config, so asking for one knob here can't silently drop the
      // dense leg this deployment runs on.
      service = serviceForRequest(p.config, pool);
    } catch (err) {
      if (
        err instanceof Error &&
        'status' in err &&
        err.status === 400 &&
        'errors' in err
      ) {
        return res.status(400).json({ error: err.message, errors: err.errors });
      }
      return next(err);
    }
    let candidates: Candidate[];
    try {
      const sStart = Date.now();
      ({ candidates } = await service.search(p.query, { gid }));
      timings.search = Date.now() - sStart;
    } catch (err) {
      return next(err);
    }
    candidates.forEach((c, i) => {
      const id = Number(c.taskId);
      if (Number.isFinite(id) && !relevanceRank.has(id))
        relevanceRank.set(id, i);
    });
    // Explicit seeds win; otherwise seed from the top search hits.
    if (seeds.length === 0) {
      seeds = candidates
        .slice(0, p.seedTopK)
        .map((c) => Number(c.taskId))
        .filter(Number.isFinite);
    }
  }

  // 2. Validate explicit seeds exist in THIS graph (search-derived seeds always do).
  if (p.seeds.length) {
    const { rows } = await pool.query<{ id: number }>(
      'SELECT id FROM tasks WHERE graph_id = $1 AND id = ANY($2)',
      [gid, p.seeds],
    );
    const present = new Set(rows.map((r) => Number(r.id)));
    const missing = p.seeds.filter((id) => !present.has(id));
    if (missing.length) {
      return res
        .status(400)
        .json({ error: `seed(s) not found in graph: ${missing.join(', ')}` });
    }
  }

  // No seeds resolved (e.g. query matched nothing and none were given) → empty pack.
  if (seeds.length === 0) {
    timings.total = Date.now() - t0;
    return res.json({
      seeds: [],
      nodes: [],
      edges: [],
      timings,
      truncated: false,
    });
  }

  // 3. Load edges and run the pure neighborhood selection.
  const eStart = Date.now();
  const { rows: edgeRows } = await pool.query<{
    source_id: number;
    target_id: number;
    type: EdgeType;
  }>('SELECT source_id, target_id, type FROM edges WHERE graph_id = $1', [gid]);
  const { ids, dist, edges, truncated } = buildNeighborhood({
    seeds,
    edges: edgeRows,
    edgeTypes: p.edgeTypes,
    hops: p.hops,
    maxNodes: p.maxNodes,
    relevanceRank,
    alpha: p.alpha,
  });
  timings.expand = Date.now() - eStart;

  // 4. Hydrate bodies (one query), preserving the selection order from `ids`.
  const hStart = Date.now();
  const { rows: nodeRows } = await pool.query<{ id: number; content: string }>(
    'SELECT id, content FROM tasks WHERE graph_id = $1 AND id = ANY($2)',
    [gid, ids],
  );
  const byId = new Map<
    number,
    { title: string; status: string; body: string }
  >();
  const metaById = new Map<number, TaskMeta>(); // sidecar so the unfiltered node shape stays pristine
  for (const row of nodeRows) {
    const { meta, body } = parseMarkdown(row.content || '');
    byId.set(Number(row.id), {
      title: meta.title != null ? String(meta.title) : '',
      status: meta.status != null ? String(meta.status) : 'todo',
      body: body || '',
    });
    metaById.set(Number(row.id), meta || {});
  }
  let nodes: ContextNode[] = [];
  for (const id of ids) {
    const n = byId.get(id);
    if (!n) continue;
    const full = n.body;
    const clipped =
      p.maxBodyChars >= 0 && full.length > p.maxBodyChars
        ? full.slice(0, p.maxBodyChars)
        : full;
    const node: ContextNode = {
      id,
      title: n.title,
      status: n.status,
      dist: dist.get(id) ?? null,
      body: clipped,
    };
    if (clipped.length < full.length) node.bodyTruncated = true;
    nodes.push(node);
  }
  timings.hydrate = Date.now() - hStart;

  // E15.B1 — apply the metadata filter at OUTPUT, with the bridge rule. Expansion
  // above ran on STRUCTURE alone; the filter only chooses what to RETURN. When no
  // filter is given the response is byte-identical to the pre-B1 contract.
  let outEdges = edges;
  if (p.filter) {
    const presentIds = nodes.map((n) => n.id);
    const matchSet = new Set(
      nodes.filter((n) => p.match(metaById.get(n.id) || {})).map((n) => n.id),
    );
    const bridges = findBridges(presentIds, edges, matchSet);
    const keep = new Set([...matchSet, ...bridges]);
    nodes = nodes
      .filter((n) => keep.has(n.id))
      .map((n) => {
        const out: ContextNode = { ...n, meta: metaById.get(n.id) || {} };
        if (bridges.has(n.id)) out.bridge = true;
        return out;
      });
    outEdges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
  }

  timings.total = Date.now() - t0;

  res.json({ seeds, nodes, edges: outEdges, timings, truncated });
});

export default router;

// E15.B3 — signed-graph inconsistency detection. PURE: takes an in-memory edge
// list, returns the flagged cycles, so it unit-tests directly.
//
// Definition (balance theory): an inconsistency is a DIRECTED cycle in the
// supports/contradicts subgraph with an ODD number of `contradicts` edges.
//   - odd contradicts  → unbalanced → FLAG (a real tension).
//   - even contradicts → balanced (mutual disagreement / enemy-of-enemy) → skip.
//   - zero contradicts (pure supports) → circular reasoning, not contradiction → skip (v1).
// We scan ONLY supports/contradicts edges and follow them DIRECTED (the
// implication chain must close on itself). `required for` / `related to` are
// ignored. This is never a write guard and never auto-resolves — it surfaces
// structure for a human to adjudicate (like a merge conflict).

import type { EdgePurpose } from './edgePurpose.ts';

const SIGNED_PURPOSES = new Set(['supports', 'contradicts']);

// Either shape we get fed: PG rows ({source_id,target_id,purpose}) or
// /graph-map rows ({source,target,purpose}).
export interface SignedEdgeInput {
  source?: number | string | null;
  target?: number | string | null;
  source_id?: number | string | null;
  target_id?: number | string | null;
  purpose: EdgePurpose;
}

export interface SignedCycleEdge {
  source: number;
  target: number;
  purpose: 'supports' | 'contradicts';
}

export interface SignedCycle {
  nodes: number[];
  edges: SignedCycleEdge[];
  length: number;
  contradicts: number;
  balanced: boolean;
}

export interface FindInconsistenciesOptions {
  mode?: 'graph' | 'claim';
  start?: number | null;
  maxCycleLen?: number;
  maxCycles?: number;
  maxSteps?: number;
}

export interface InconsistencyResult {
  inconsistencies: SignedCycle[];
  truncated: boolean;
  scanned: { nodes: number; edges: number };
}

// Build a directed adjacency: Map<source, Array<{to, contra}>>, contra=1 for a
// `contradicts` edge, 0 for `supports`.
function buildSignedAdjacency(edges: readonly SignedEdgeInput[]): {
  adj: Map<number, Array<{ to: number; contra: number }>>;
  nodes: Set<number>;
} {
  const adj = new Map<number, Array<{ to: number; contra: number }>>();
  const nodes = new Set<number>();
  for (const e of edges) {
    const purpose = e.purpose;
    if (!SIGNED_PURPOSES.has(purpose)) continue;
    const s = Number(e.source ?? e.source_id);
    const t = Number(e.target ?? e.target_id);
    if (!Number.isFinite(s) || !Number.isFinite(t) || s === t) continue;
    const list = adj.get(s);
    const entry = { to: t, contra: purpose === 'contradicts' ? 1 : 0 };
    if (list) list.push(entry);
    else adj.set(s, [entry]);
    nodes.add(s);
    nodes.add(t);
  }
  return { adj, nodes };
}

function canonicalCycle(
  pathNodes: number[],
  edgesOnPath: SignedCycleEdge[],
  contradicts: number,
): SignedCycle {
  return {
    nodes: pathNodes,
    edges: edgesOnPath,
    length: edgesOnPath.length,
    contradicts,
    balanced: contradicts % 2 === 0,
  };
}

/**
 * Find signed inconsistencies (odd-contradicts directed cycles).
 *
 * @param edges  edge rows; only supports/contradicts are considered.
 * @param opts.mode  'graph' (graph-wide enumeration) or 'claim' (cycles through `start`).
 * @param opts.start required for mode 'claim' (the node id).
 * @param opts.maxCycleLen max edges in a reported cycle.
 * @param opts.maxCycles cap on reported cycles.
 * @param opts.maxSteps DFS-step budget (deterministic stand-in for a time budget).
 */
export function findSignedInconsistencies(
  edges: readonly SignedEdgeInput[],
  opts: FindInconsistenciesOptions = {},
): InconsistencyResult {
  const {
    mode = 'graph',
    start = null,
    maxCycleLen = 6,
    maxCycles = 50,
    maxSteps = 200000,
  } = opts;

  const { adj, nodes } = buildSignedAdjacency(edges);
  const inconsistencies: SignedCycle[] = [];
  let truncated = false;
  let steps = 0;
  let edgeCount = 0;
  for (const list of adj.values()) edgeCount += list.length;

  const purposeOf = (contra: number): 'contradicts' | 'supports' =>
    contra === 1 ? 'contradicts' : 'supports';

  // DFS that walks directed signed edges from `origin`, closing cycles back to
  // it. `minNode` (graph mode) keeps `origin` the smallest id in any cycle, so
  // each directed cycle is enumerated exactly once (rotation-dedup, Johnson-style).
  function walk(origin: number, minNode: number | null): void {
    const path: number[] = [origin];
    const onPath = new Set<number>([origin]);
    const edgesOnPath: SignedCycleEdge[] = [];

    const dfs = (node: number, contradicts: number): void => {
      if (inconsistencies.length >= maxCycles) {
        truncated = true;
        return;
      }
      if (++steps > maxSteps) {
        truncated = true;
        return;
      }
      for (const { to, contra } of adj.get(node) || []) {
        if (to === origin) {
          // Closing the cycle. Need ≥1 edge already on the path so the closure
          // makes a real cycle (≥2 edges; self-loops are filtered at build).
          if (edgesOnPath.length >= 1) {
            const total = contradicts + contra;
            if (total % 2 === 1) {
              inconsistencies.push(
                canonicalCycle(
                  [...path],
                  [
                    ...edgesOnPath,
                    {
                      source: node,
                      target: origin,
                      purpose: purposeOf(contra),
                    },
                  ],
                  total,
                ),
              );
              if (inconsistencies.length >= maxCycles) {
                truncated = true;
                return;
              }
            }
          }
          continue;
        }
        if (minNode !== null && to < minNode) continue; // keep origin the min
        if (onPath.has(to)) continue; // simple cycles only
        if (edgesOnPath.length + 1 >= maxCycleLen) continue; // closing edge would exceed cap
        onPath.add(to);
        path.push(to);
        edgesOnPath.push({
          source: node,
          target: to,
          purpose: purposeOf(contra),
        });
        dfs(to, contradicts + contra);
        edgesOnPath.pop();
        path.pop();
        onPath.delete(to);
        if (truncated && inconsistencies.length >= maxCycles) return;
      }
    };
    dfs(origin, 0);
  }

  if (mode === 'claim') {
    if (start == null || !Number.isFinite(Number(start))) {
      throw new Error('claim mode requires a numeric start node id');
    }
    walk(Number(start), null);
  } else {
    for (const s of [...nodes].sort((a, b) => a - b)) {
      if (inconsistencies.length >= maxCycles) {
        truncated = true;
        break;
      }
      walk(s, s);
    }
  }

  return {
    inconsistencies,
    truncated,
    scanned: { nodes: nodes.size, edges: edgeCount },
  };
}

export default { findSignedInconsistencies };

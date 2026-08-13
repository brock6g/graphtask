// Runtime-checked access to guard-scoped graph context. requireGraph (in
// src/auth/require.ts) attaches both `req.graph` and `req.graphMember`
// atomically; guarded handlers call this once and get a concrete pair instead
// of asserting `req.graph!` or casting. Calling it before requireGraph ran is
// a wiring bug and fails loudly.

import type { Request } from 'express';
import type { GraphRow, GraphMemberRow } from '../db/rows.ts';

export interface GraphContext {
  graph: GraphRow;
  graphMember: GraphMemberRow | null;
}

export function graphContext(req: Request): GraphContext {
  const { graph, graphMember } = req;
  if (!graph || graphMember === undefined) {
    throw new Error(
      'graphContext: req.graph / req.graphMember missing — requireGraph must run before this handler',
    );
  }
  return { graph, graphMember };
}

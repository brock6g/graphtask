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

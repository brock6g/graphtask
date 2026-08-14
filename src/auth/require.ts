// Per-route guards that load the graph, run an ACL predicate, and attach
// `req.graph` + `req.graphMember` for the handler. They also stamp implicit
// presence on writes — folded in here so the touch can't fire before the
// access check passes.
//
// Post-Phase-B5c: there's no separate invite-token URL anymore. Anonymous
// access is gated entirely by `graph.anon_role`, which the predicates in
// access.js read directly off the row.
import type { Request, Response, NextFunction } from 'express';
import * as presence from '../presence.ts';
import {
  canEdit,
  canManage,
  canRead,
  loadGraph,
  loadMembership,
} from './access.ts';
import { resolveAgentName } from '../writerName.ts';
import type { GraphMemberRow, GraphRow, UserRow } from '../db/rows.ts';

export type GuardLevel = 'read' | 'edit' | 'manage';

type GuardCheck = (
  user: UserRow | null,
  graph: GraphRow,
  member: GraphMemberRow | null,
) => boolean;

const CHECKS: Record<GuardLevel, GuardCheck> = {
  read: canRead,
  edit: canEdit,
  manage: canManage,
};

export function requireGraph(level: GuardLevel) {
  const check = CHECKS[level];
  if (!check) throw new Error(`unknown require level: ${level}`);
  return async function requireGraphMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const gidParam = req.params.gid ?? req.params.id;
    // Named route params are always strings at runtime; the string[] arm of
    // Express 5's ParamsDictionary only exists for wildcard/regex routes.
    const gid = typeof gidParam === 'string' ? gidParam : undefined;
    if (!gid) {
      res.status(400).json({ error: 'graph id missing' });
      return;
    }
    let graph: GraphRow | null;
    let member: GraphMemberRow | null;
    try {
      graph = await loadGraph(gid);
      if (!graph) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      member = req.user ? await loadMembership(gid, req.user.id) : null;
    } catch (err) {
      next(err);
      return;
    }
    if (!check(req.user, graph, member)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    req.graph = graph;
    req.graphMember = member;
    // Implicit presence touch: any mutating request from an identified writer
    // counts as "I'm here" and refreshes the avatar TTL. Matches the Phase A
    // behavior that lived in app.js, but now only fires after the ACL passes.
    if (req.method !== 'GET' && req.writer?.id) {
      // Agents are named authoritatively from the token owner (the operator),
      // not the client-sent X-Writer-Name — which is seeded from the repo's
      // git author and is wrong on shared repos. Humans pass through unchanged:
      // the browser owns its identity (Clerk name / rename modal / email), and
      // this touch fires for human writes too, so we must not override them.
      const name =
        req.writer.type === 'agent'
          ? resolveAgentName({ user: req.user, clientName: req.writer.name })
          : req.writer.name;
      presence.touch(
        graph.id,
        req.writer.id,
        name,
        req.writer.type,
        req.user?.id ?? null,
      );
    }
    next();
  };
}

// Sign-in guard for non-graph routes (me, prefs): 401s anonymous requests.
// Graph routes use requireGraph(...) instead — the graph guards read the user
// off req.user and enforce the ACL in one pass. Handlers still narrow
// `req.user` themselves (TS closures lose the middleware's narrowing); the
// middleware is the router-level gate.
export function requireUser(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ error: 'sign in required' });
    return;
  }
  next();
}

// Browser-session guard for credential-management routes: an agent token can
// NOT mint new tokens or revoke peers (a leaked token's blast radius stays
// limited to graph access, not credential escalation).
export function requireBrowserUser(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ error: 'sign in required' });
    return;
  }
  if (req.viaAgentToken) {
    res.status(403).json({ error: 'agent tokens cannot manage tokens' });
    return;
  }
  next();
}

// Pick read vs edit based on HTTP method. Cheap default for sub-resource
// routers (tasks, edges) where every GET is a read and every other verb is
// an edit. Routers that need finer granularity (graphs.js needs `manage` on
// PATCH/DELETE) attach `requireGraph(level)` per route instead.
export function requireGraphForMethod(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const level: GuardLevel = req.method === 'GET' ? 'read' : 'edit';
  return requireGraph(level)(req, res, next);
}

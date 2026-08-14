import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import graphsRouter from './routes/graphs.ts';
import tasksRouter from './routes/tasks.ts';
import edgesRouter from './routes/edges.ts';
import batchRouter from './routes/batch.ts';
import graphViewRouter from './routes/graphView.ts';
import presenceRouter from './routes/presence.ts';
import membersRouter from './routes/members.ts';
import meRouter from './routes/me.ts';
import graphPrefsRouter from './routes/graphPrefs.ts';
import selectionRouter from './routes/selection.ts';
import uploadsRouter from './routes/uploads.ts';
import reportsRouter from './routes/reports.ts';
import refreshRouter from './routes/refresh.ts';
import refreshesAllRouter from './routes/refreshesAll.ts';
import searchRouter from './routes/search.ts';
import searchAllRouter from './routes/searchAll.ts';
import reportsAllRouter from './routes/reportsAll.ts';
import contextRouter from './routes/context.ts';
import frontierRouter from './routes/frontier.ts';
import decisionsAtRiskRouter from './routes/decisionsAtRisk.ts';
import inconsistencyRouter from './routes/inconsistency.ts';
import structureRouter from './routes/structure.ts';
import {
  startSse,
  subscribe,
  unsubscribe,
  tryReserveSlot,
  releaseSlot,
  broadcastPresence,
} from './sse.ts';
import { writerType } from './writerType.ts';
import { getAdapter } from './auth/index.ts';
import { verifyAuth } from './auth/middleware.ts';
import { requireGraph, requireGraphForMethod } from './auth/require.ts';
import * as presence from './presence.ts';
import * as selectionState from './selectionState.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(writerType);

// Auth wiring. The adapter is selected once at boot from AUTH_PROVIDER; its
// middlewares (e.g. Clerk's session reader) run before verifyAuth so that
// verifyAuth can attribute the request to a user row. With AUTH_PROVIDER=none
// (the default) verifyAuth itself is a no-op: req.user stays null.
const authAdapter = await getAdapter();
for (const mw of authAdapter.middlewares()) app.use(mw);
app.use(verifyAuth);

app.use(express.static(path.join(__dirname, '..', 'public')));

// Frontend bootstrap: tells the browser whether to load Clerk JS and which
// publishable key to use. Auth-off deployments get `{auth_enabled: false}` and
// render no sign-in chrome.
app.get('/api/config', (req, res) => {
  const provider = authAdapter.provider;
  res.json({
    auth_enabled: provider !== 'none',
    provider,
    publishable_key: authAdapter.publishableKey?.() ?? null,
    // The frontend needs the internal user UUID (not Clerk's user_xxx id)
    // to partition the sidebar by `graph.owner_user_id`. Exposed only when
    // the request resolved to a signed-in user; null otherwise.
    viewer_user_id: req.user?.id ?? null,
  });
});

// Server-sent events for live graph updates. Pushes one event per task/edge
// mutation, payload `{ graph_id, kind, op }`. Browser subscribes via
// EventSource and refetches the graph on each event. canRead-gated so that
// auth-on instances don't leak private graph traffic to anonymous viewers.
app.get<{ gid: string }>(
  '/api/graphs/:gid/events',
  requireGraph('read'),
  (req, res) => {
    const { gid } = req.params;
    // Cap concurrent SSE connections to stay below the process fd ceiling.
    // Browsers using EventSource will retry automatically after Retry-After.
    if (!tryReserveSlot()) {
      res
        .set('Retry-After', '10')
        .status(503)
        .json({ error: 'too many concurrent viewers; please retry' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(`: connected\n\n`);
    subscribe(gid, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {}
    }, 25000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe(gid, res);
      releaseSlot();
      try {
        res.end();
      } catch {}
    });
  },
);

// :gid is an opaque short string; no format validation here. A bad id just
// won't match any row and the guard returns 404. Each sub-router carries the
// guard that matches its access shape: tasks/edges use the method-pick
// (GET=read, write=edit); the graph view + presence are read-only surfaces;
// the graphs router applies per-route guards internally because PATCH/DELETE
// require `manage`, not `edit`.
app.use('/api/graphs', graphsRouter);
app.use('/api/graphs/:gid/tasks', requireGraphForMethod, tasksRouter);
app.use('/api/graphs/:gid/edges', requireGraphForMethod, edgesRouter);
// Batch upsert (E14.1): nodes + edges in one transactional, idempotent call for
// dynamic-workflow write-back. A write surface, so method-pick guard (edit).
app.use('/api/graphs/:gid/batch', requireGraphForMethod, batchRouter);
app.use('/api/graphs/:gid/graph', requireGraph('read'), graphViewRouter);
// Search reads the graph's nodes and never mutates, so it's read-scoped even
// though it's a POST (the query rides in the body). A viewer can search.
app.use('/api/graphs/:gid/search', requireGraph('read'), searchRouter);
// Cross-graph search has no :gid to guard — it derives its own scope (owned +
// member graphs) from req.user inside the handler, and 401s anonymous callers.
app.use('/api/search', searchAllRouter);
// Cross-graph report rail (E16.5): like the graph LIST, it derives its own
// scope (owned + member graphs that have a report) from req.user and returns []
// for anonymous callers — no :gid to guard, and no 401 (an anon viewer simply
// owns nothing, exactly as the sidebar shows them).
app.use('/api/reports', reportsAllRouter);
// Context-pack (#457/E13): one-call k-hop neighborhood WITH bodies. Reads the
// graph + reuses the pooled search model; read-scoped like /search even though
// it's a POST (the query/seeds ride in the body).
app.use('/api/graphs/:gid/context', requireGraph('read'), contextRouter);
app.use('/api/graphs/:gid/frontier', requireGraph('read'), frontierRouter);
app.use(
  '/api/graphs/:gid/decisions/at-risk',
  requireGraph('read'),
  decisionsAtRiskRouter,
);
app.use(
  '/api/graphs/:gid/inconsistencies',
  requireGraph('read'),
  inconsistencyRouter,
);
app.use('/api/graphs/:gid/structure', requireGraph('read'), structureRouter);
app.use('/api/graphs/:gid/presence', requireGraph('read'), presenceRouter);
app.use('/api/graphs/:gid/selection', requireGraph('read'), selectionRouter);
app.use('/api/graphs/:gid/prefs', requireGraph('read'), graphPrefsRouter);
app.use('/api/graphs/:gid/uploads', requireGraphForMethod, uploadsRouter);
// The graph's human-readable report (E16). A write surface (GET=read report,
// PUT=upsert report), so the method-pick guard: a viewer/anon reads, an editor
// writes. The report lives outside tasks/edges, so this never mutates the graph.
app.use('/api/graphs/:gid/report', requireGraphForMethod, reportsRouter);
// Scheduled refresh (3834): per-graph schedule + purpose prompt. Same
// isolation rule as /report — config writes never touch the graph itself.
// Method-pick guard: a viewer reads the schedule, an editor sets/completes it.
app.use('/api/graphs/:gid/refresh', requireGraphForMethod, refreshRouter);
// The executor poll surface: which of MY graphs are due? Derives its own
// scope (owned + member) from req.user like /api/reports; anon gets [].
app.use('/api/refreshes', refreshesAllRouter);
app.use('/api/graphs/:gid/members', membersRouter);
app.use('/api/me', meRouter);

startSse();
presence.startReaper();
presence.startActiveSweep();
presence.onChange((graphId, op, writer) => {
  broadcastPresence(graphId, {
    graph_id: graphId,
    kind: 'presence',
    op,
    writer,
  });
  // When a writer leaves (Stop hook DELETE, sendBeacon on unload, idle reaper),
  // wipe their selection state so peers' colored outlines and cursor labels
  // disappear in the same SSE round-trip rather than lingering.
  if (op === 'depart') selectionState.clearSelection(graphId, writer.id);
});

// Fan out per-writer selection changes. The frame shape rides on
// broadcastPresence (it's a generic per-graph SSE channel; clients route
// by `kind`). Payload from selectionState includes writer_id + the
// node_ids/edge_ids/editing/cursor_anchor snapshot.
selectionState.onChange((graphId, op, payload) => {
  broadcastPresence(graphId, {
    graph_id: graphId,
    kind: 'selection',
    op,
    ...payload,
  });
});

// Single-node permalink — ONE naming system for nodes (owner decision
// 2026-08-07): /g/:gid?node=<id> IS the node link, and it renders the
// standalone reading page (public/node.html), NOT the SPA — a shared node
// link opens as readable markdown for everyone, whatever view the sender was
// in. It shows one node's markdown off a single API read instead of booting
// cytoscape + the editor bundle + SSE. Any explicit ?view= (graph, reader)
// means "open the SPA in that view" — the reading page's "Open graph" mints
// ?node=<id>&view=graph, and the canvas keeps that shape in the bar while a
// node is selected so refresh stays on the canvas. Non-numeric ?node= values
// fall through to the SPA too, whose deep-link handler just won't match them.
// Must sit above the SPA fallback below. Access control is unchanged: the
// page is a shell, and the /api reads it makes are gated exactly as before
// (a viewer with no access gets a 403 and the page says so).
app.get('/g/:gid', (req, res, next) => {
  const nodeId = req.query.node;
  if (
    typeof nodeId === 'string' &&
    /^[0-9]+$/.test(nodeId) &&
    !req.query.view
  ) {
    return res.sendFile(path.join(__dirname, '..', 'public', 'node.html'));
  }
  next();
});

// The retired /g/:gid/n/:id path shape. Permanent redirect so links minted
// before the query shape (old tabs, pasted chats, bookmarks) keep landing on
// the same reading page.
app.get('/g/:gid/n/:id', (req, res) => {
  res.redirect(
    301,
    `/g/${encodeURIComponent(req.params.gid)}?node=${encodeURIComponent(req.params.id)}`,
  );
});

// SPA fallback: client-side routes like /g/:gid only exist in the frontend.
// On a fresh page load (paste URL, refresh, bookmark) the browser does a real
// GET and would otherwise 404. Serve index.html instead so the JS can read
// the URL and resolve the active graph. Only triggers for HTML navigations
// — asset requests (which advertise Accept: */* or specific MIME types) fall
// through to a normal 404 so a missing /style.css doesn't silently get HTML.
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api/')) return next();
  const accept = req.headers.accept || '';
  if (!accept.includes('text/html')) return next();
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

export default app;

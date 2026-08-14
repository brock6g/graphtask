import { Router } from 'express';
import pool from '../db.ts';
import { mergeFields, flattenJsonb, unflattenJsonb } from '../merge.ts';
import type { FlatFields } from '../merge.ts';
import { requireGraph } from '../auth/require.ts';
import { authEnabled } from '../auth/index.ts';
import { canEdit, canManage } from '../auth/access.ts';
import { broadcastGraphEvent } from '../sse.ts';
import { isErrorWithCode } from '../errors.ts';
import { graphContext } from '../http/graphContext.ts';
import { isRecord, requestBody } from '../http/requestBody.ts';
import type { AnonRole, GraphRow } from '../db/rows.ts';

const router = Router();

const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
const ALLOWED_SETTINGS_KEYS = ['font', 'font_color', 'bg_color'] as const;
const ALLOWED_ANON_ROLES = ['none', 'viewer', 'editor'] as const;
const ALLOWED_FONT_IDS = ['inter', 'garamond', 'roboto'] as const;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

// Validate a partial settings patch. Each key must be in ALLOWED_SETTINGS_KEYS;
// null clears the key (server merges and strips nulls). Returns the validated
// record — every surviving value is a string or null — or an error result.
function validateSettings(
  settings: unknown,
): { error: string } | { value: Record<string, unknown> } {
  if (!isRecord(settings)) return { error: 'settings must be an object' };
  for (const k of Object.keys(settings)) {
    if (!ALLOWED_SETTINGS_KEYS.some((key) => key === k))
      return { error: `unknown settings key: ${k}` };
    const v = settings[k];
    if (v === null) continue; // null clears the key
    if (k === 'font') {
      if (typeof v !== 'string' || !ALLOWED_FONT_IDS.some((f) => f === v)) {
        return { error: `font must be one of: ${ALLOWED_FONT_IDS.join(', ')}` };
      }
    } else {
      // font_color / bg_color
      if (typeof v !== 'string' || !HEX_COLOR_RE.test(v)) {
        return { error: `${k} must be a 6-digit hex color` };
      }
    }
  }
  return { value: settings };
}

function validateName(name: unknown): { error: string } | { value: string } {
  if (typeof name !== 'string') return { error: 'name is required' };
  const trimmed = name.trim();
  if (trimmed.length === 0) return { error: 'name is required' };
  if (name.length > NAME_MAX)
    return { error: `name must be ${NAME_MAX} characters or less` };
  return { value: name };
}

function validateDescription(
  description: unknown,
): { error: string } | { value: string | null } {
  if (description === undefined || description === null) return { value: null };
  if (typeof description !== 'string')
    return { error: 'description must be a string' };
  if (description.length > DESCRIPTION_MAX)
    return {
      error: `description must be ${DESCRIPTION_MAX} characters or less`,
    };
  return { value: description };
}

function isAnonRole(value: unknown): value is AnonRole {
  return (
    typeof value === 'string' && ALLOWED_ANON_ROLES.some((r) => r === value)
  );
}

// Listing endpoint. Post-Phase-B5c there's no public-directory concept —
// `anon_role` controls who can access a graph via its URL, not whether
// strangers can discover it. So the listing simply returns:
//   - authed:    graphs you own + graphs you're a member of
//   - anonymous: empty (legacy un-owned graphs remain reachable by URL only)
router.get('/', async (req, res) => {
  if (!req.user) return res.json([]);
  const result = await pool.query<GraphRow>(
    `SELECT * FROM graphs
      WHERE owner_user_id = $1
         OR id IN (SELECT graph_id FROM graph_members WHERE user_id = $1)
      ORDER BY updated_at DESC, id DESC`,
    [req.user.id],
  );
  res.json(result.rows);
});

router.post('/', async (req, res) => {
  const body = requestBody(req);
  // Orphan guard. On an accounts-enabled instance, silently creating an
  // owner-less graph for an unauthenticated caller is a footgun: it returns
  // 201 but the graph has owner_user_id = NULL, so it never shows in the
  // caller's "My graphs" and is reachable only by URL — easy to think you
  // saved work you actually orphaned. Refuse unless the caller either
  // authenticates (agent token / session) or explicitly opts in with
  // `allow_anonymous: true`. No-auth instances (authEnabled() === false) and
  // authenticated callers are unaffected. See auth-model.md.
  const allowAnonymous = body.allow_anonymous === true;
  if (!req.user && authEnabled() && !allowAnonymous) {
    return res.status(401).json({
      error: 'refusing to create a graph with no owner',
      hint:
        'This instance has accounts enabled, but this request is unauthenticated — ' +
        'the graph would have no owner and never appear in your "My graphs". Send an ' +
        'agent token (Authorization: Bearer gt_…) to save it to your account, or pass ' +
        '{"allow_anonymous": true} to intentionally create an owner-less, URL-only graph.',
    });
  }

  const name = validateName(body.name);
  if ('error' in name) return res.status(400).json({ error: name.error });
  const description = validateDescription(body.description);
  if ('error' in description)
    return res.status(400).json({ error: description.error });

  // graphs.id has a Postgres DEFAULT that generates a random string. On the
  // negligible chance of an id collision, retry with a fresh DEFAULT. New
  // graphs default to is_public=false at the schema level. Anonymous create
  // is still allowed — those rows land with owner_user_id = NULL and behave
  // as legacy URL-bearer graphs forever, even on an auth-on deployment.
  const ownerUserId = req.user?.id ?? null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const result = await pool.query<GraphRow>(
        `INSERT INTO graphs (name, description, owner_user_id, last_modified_by)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [name.value.trim(), description.value, ownerUserId, req.writerType],
      );
      return res.status(201).json(result.rows[0]);
    } catch (err) {
      if (!isErrorWithCode(err) || err.code !== '23505') throw err; // unique_violation on id — retry
    }
  }
  res.status(500).json({ error: 'failed to allocate graph id' });
});

router.get<{ id: string }>('/:id', requireGraph('read'), async (req, res) => {
  // requireGraph already loaded the row into req.graph; no second query.
  // Annotate with the viewer's capabilities so the frontend can toggle
  // read-only mode without a second roundtrip.
  const { graph, graphMember } = graphContext(req);
  res.json({
    ...graph,
    viewer_can_edit: canEdit(req.user, graph, graphMember),
    viewer_can_manage: canManage(req.user, graph),
  });
});

router.patch<{ id: string }>(
  '/:id',
  requireGraph('manage'),
  async (req, res) => {
    const body = requestBody(req);
    const name = body.name;
    const description = body.description;
    const settings = body.settings;
    const anon_role = body.anon_role;
    const base_version = body.base_version;
    const base_row = body.base_row;

    // Caller has to ask for at least one field change. base_row / base_version
    // don't count — they describe intent for the merge, not the write itself.
    if (
      name === undefined &&
      description === undefined &&
      settings === undefined &&
      anon_role === undefined
    ) {
      return res.status(400).json({ error: 'nothing to update' });
    }

    let validatedName: string | undefined;
    if (name !== undefined) {
      const r = validateName(name);
      if ('error' in r) return res.status(400).json({ error: r.error });
      validatedName = r.value;
    }
    let validatedDescription: string | null | undefined;
    if (description !== undefined) {
      const r = validateDescription(description);
      if ('error' in r) return res.status(400).json({ error: r.error });
      validatedDescription = r.value;
    }
    let validatedSettings: Record<string, unknown> | undefined;
    if (settings !== undefined) {
      const r = validateSettings(settings);
      if ('error' in r) return res.status(400).json({ error: r.error });
      validatedSettings = r.value;
    }
    if (anon_role !== undefined && !isAnonRole(anon_role)) {
      return res.status(400).json({
        error: `anon_role must be one of ${ALLOWED_ANON_ROLES.join(', ')}`,
      });
    }

    const curRes = await pool.query<GraphRow>(
      'SELECT * FROM graphs WHERE id = $1',
      [req.params.id],
    );
    if (curRes.rows.length === 0)
      return res.status(410).json({ error: 'graph no longer exists' });
    const existing = curRes.rows[0];

    // Build the writer's intended full row from their base view + partial
    // changes. Settings is a shallow merge so writers can patch individual
    // appearance keys without overwriting the rest; explicit `null` clears
    // a key back to the app default.
    const base: FlatFields = isRecord(base_row) ? base_row : { ...existing };
    let writerSettings: Record<string, unknown> = {
      ...(isRecord(base.settings) ? base.settings : {}),
    };
    if (validatedSettings !== undefined) {
      for (const [k, v] of Object.entries(validatedSettings)) {
        if (v !== null) writerSettings[k] = v;
      }
      const nullKeys = Object.entries(validatedSettings)
        .filter(([, v]) => v === null)
        .map(([k]) => k);
      if (nullKeys.length > 0) {
        writerSettings = Object.fromEntries(
          Object.entries(writerSettings).filter(([k]) => !nullKeys.includes(k)),
        );
      }
    }
    const writerRow: FlatFields = {
      name: validatedName !== undefined ? validatedName.trim() : base.name,
      description:
        validatedDescription !== undefined
          ? validatedDescription
          : base.description,
      settings: writerSettings,
      anon_role: anon_role !== undefined ? anon_role : base.anon_role,
    };

    // Three-way merge fires only when the client opted in (base_row +
    // base_version) AND a concurrent write happened. Otherwise the writer's
    // row is the final row (backward compat for older clients).
    let finalRow: FlatFields;
    if (
      base_row &&
      base_version !== undefined &&
      base_version !== existing.version
    ) {
      const { merged } = mergeFields(
        flattenJsonb(base, 'settings'),
        flattenJsonb(writerRow, 'settings'),
        flattenJsonb(existing, 'settings'),
        {
          writerType: req.writerType,
          currentWriterType: existing.last_modified_by,
        },
      );
      const unflat = unflattenJsonb(merged, 'settings');
      finalRow = {
        name: unflat.name,
        description: unflat.description,
        settings: unflat.settings || {},
        anon_role: writerRow.anon_role,
      };
    } else {
      finalRow = writerRow;
    }

    const result = await pool.query<GraphRow>(
      `UPDATE graphs
        SET name = $1,
            description = $2,
            settings = $3::jsonb,
            anon_role = $4,
            version = version + 1,
            last_modified_by = $5,
            updated_at = NOW()
      WHERE id = $6
    RETURNING *`,
      [
        finalRow.name,
        finalRow.description,
        JSON.stringify(finalRow.settings || {}),
        finalRow.anon_role,
        req.writerType,
        req.params.id,
      ],
    );
    if (result.rows.length === 0)
      return res.status(410).json({ error: 'graph no longer exists' });
    // Push an SSE frame so live viewers refetch — without this, an anon_role
    // flip (e.g. viewer → none) doesn't reach an open incognito tab until the
    // viewer manually reloads. Same pattern as graph_members.DELETE; the
    // graphs table itself has no DB trigger.
    broadcastGraphEvent(result.rows[0].id, {
      graph_id: result.rows[0].id,
      kind: 'graphs',
      op: 'UPDATE',
      id: result.rows[0].id,
    });
    res.json(result.rows[0]);
  },
);

// Claim a legacy (un-owned) graph as the signed-in user. Only succeeds when
// `owner_user_id IS NULL` — owned graphs are off-limits regardless of who
// requests. Idempotent if the requester is already the owner (no-op 200).
// The localStorage `created: true` flag in the browser drives auto-claim on
// sign-in (see public/app.js); this endpoint trusts URL-bearer access for
// legacy graphs since that was Phase A's model anyway.
router.post<{ id: string }>('/:id/claim', async (req, res) => {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'sign in required' });
  const cur = await pool.query<{ owner_user_id: string | null }>(
    'SELECT owner_user_id FROM graphs WHERE id = $1',
    [req.params.id],
  );
  if (cur.rows.length === 0)
    return res.status(404).json({ error: 'not found' });
  const ownerId = cur.rows[0].owner_user_id;
  if (ownerId === user.id) {
    return res.json({ claimed: false, already_owner: true });
  }
  if (ownerId !== null) {
    return res.status(403).json({ error: 'already claimed by another user' });
  }
  const r = await pool.query<GraphRow>(
    `UPDATE graphs SET owner_user_id = $1, updated_at = NOW()
      WHERE id = $2 AND owner_user_id IS NULL RETURNING *`,
    [user.id, req.params.id],
  );
  if (r.rows.length === 0) {
    // Lost the race to another claimer in the milliseconds since the SELECT.
    return res.status(403).json({ error: 'already claimed by another user' });
  }
  res.json({ claimed: true, graph: r.rows[0] });
});

router.delete<{ id: string }>(
  '/:id',
  requireGraph('manage'),
  async (req, res) => {
    const result = await pool.query<{ id: string }>(
      'DELETE FROM graphs WHERE id = $1 RETURNING id',
      [req.params.id],
    );
    if (result.rows.length === 0)
      return res.status(404).json({ error: 'not found' });
    res.json({ deleted: result.rows[0].id });
  },
);

// Rotate a graph's ID. The URL is the bearer token in the no-auth privacy
// model — rotating invalidates any previously shared link. ON UPDATE CASCADE
// on tasks/edges FKs propagates the new id automatically.
router.post<{ id: string }>(
  '/:id/rotate-id',
  requireGraph('manage'),
  async (req, res) => {
    const oldId = req.params.id;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const result = await pool.query<GraphRow>(
          `UPDATE graphs
            SET id = generate_short_graph_id(), updated_at = NOW()
          WHERE id = $1
        RETURNING *`,
          [oldId],
        );
        if (result.rows.length === 0)
          return res.status(404).json({ error: 'not found' });
        return res.json(result.rows[0]);
      } catch (err) {
        if (!isErrorWithCode(err) || err.code !== '23505') throw err; // unique_violation — retry
      }
    }
    res.status(500).json({ error: 'failed to allocate graph id' });
  },
);

export default router;

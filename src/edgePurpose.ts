// E15.A1 — pure edge `purpose` derivation. Kept dependency-free (no db, no
// express) so it's trivially unit-testable and importable without spinning up
// the DB pool. `purpose` is the canonical (and only accepted) edge field on
// writes; `type` is the derived-internal structural column the cycle/traversal
// SQL still keys off and reads still emit.

// The structural edge types (the derived-internal column). 'required for' is
// the only purpose that derives 'dependency'. This module is the SINGLE owner
// of the structural edge-type tuple: search's EDGE_TYPES re-exports the same
// frozen array instead of mirroring it (drift, per the migration plan).
export const EDGE_TYPES = Object.freeze(['dependency', 'related'] as const);
export type EdgeType = (typeof EDGE_TYPES)[number];

// Retained public name — same runtime array as EDGE_TYPES (alias, not a copy).
export const VALID_TYPES: readonly EdgeType[] = EDGE_TYPES;

// The four canonical purposes (directed source → target). Locked vocabulary.
export const EDGE_PURPOSES = [
  'required for',
  'supports',
  'contradicts',
  'related to',
] as const;
export type EdgePurpose = (typeof EDGE_PURPOSES)[number];
export const DEFAULT_PURPOSE: EdgePurpose = 'related to';

export function purposeToType(purpose: EdgePurpose): EdgeType {
  return purpose === 'required for' ? 'dependency' : 'related';
}

export function isEdgePurpose(value: string): value is EdgePurpose {
  return EDGE_PURPOSES.some((p) => p === value);
}

export interface EdgeKindResult {
  purpose: EdgePurpose;
  type: EdgeType;
}
export interface EdgeKindError {
  error: string;
}

// Resolve the canonical purpose + derived type from a write body. `purpose` is
// REQUIRED on every write (create / bulk / batch / patch); a legacy `type` is
// no longer accepted as input. Returns { purpose, type } or { error }.
export function resolveEdgeKind(
  body: { purpose?: unknown } = {},
): EdgeKindResult | EdgeKindError {
  const purpose = body.purpose;
  if (purpose === undefined || purpose === null) {
    return {
      error:
        "purpose is required (one of 'required for', 'supports', 'contradicts', 'related to')",
    };
  }
  if (typeof purpose !== 'string' || !isEdgePurpose(purpose)) {
    return {
      error:
        "purpose must be one of 'required for', 'supports', 'contradicts', 'related to'",
    };
  }
  return { purpose, type: purposeToType(purpose) };
}

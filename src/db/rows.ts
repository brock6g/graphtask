import type { EdgePurpose } from '../edgePurpose.ts';
import type { WriterType } from '../writerType.ts';

// Shared PostgreSQL row contracts, mirroring db/schema.sql column-for-column.
// Nullability here matches the schema exactly: a column without NOT NULL is
// `| null`, timestamptz columns parse to `Date` (pg's default type parser),
// and JSONB columns use the recursive JSON value model below.
//
// Query-only projections stay local to their query; this module owns full
// rows only. Keep schema drift out: if a column is added to schema.sql, it
// must be added here before any consumer reads it.

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type NoRows = never;

// graphs.settings is JSONB NOT NULL with a CHECK that it is an object, and
// per-graph settings are deliberately extensible (schema comment: future
// per-graph settings can be added without a schema change). An explicit JSON
// object model is therefore the exact contract, not a closed interface.
export interface GraphSettings {
  [key: string]: JsonValue;
}

export type AnonRole = 'none' | 'viewer' | 'editor';
export type MemberRole = 'viewer' | 'editor';

export interface UserRow {
  id: string; // UUID
  provider: string;
  provider_user_id: string;
  email: string | null;
  display_name: string | null;
  created_at: Date; // timestamptz NOT NULL
}

export interface GraphRow {
  id: string;
  name: string;
  description: string | null;
  settings: GraphSettings;
  created_at: Date; // timestamptz NOT NULL
  updated_at: Date; // timestamptz NOT NULL
  version: number; // integer NOT NULL
  last_modified_by: WriterType | null; // CHECK (last_modified_by IN ('human','agent'))
  owner_user_id: string | null; // UUID
  anon_role: AnonRole; // CHECK (anon_role IN ('none','viewer','editor'))
}

export interface GraphMemberRow {
  graph_id: string;
  user_id: string; // UUID
  role: MemberRole; // CHECK (role IN ('viewer','editor'))
  created_at: Date; // timestamptz NOT NULL
}

export interface TaskRow {
  id: number; // serial
  graph_id: string;
  content: string;
  meta: JsonValue; // JSONB — task metadata is genuinely extensible
  created_at: Date | null; // timestamptz, no NOT NULL
  updated_at: Date | null;
  version: number; // integer NOT NULL
  last_modified_by: WriterType | null; // CHECK (last_modified_by IN ('human','agent'))
  last_modified_by_user: string | null; // UUID
  external_id: string | null;
  run_id: string | null;
  claimed_by: string | null;
  claimed_by_name: string | null;
  claim_expires_at: Date | null;
}

export interface EdgeRow {
  id: number; // serial
  graph_id: string;
  source_id: number;
  target_id: number;
  type: 'dependency' | 'related'; // edge_type enum
  meta: JsonValue; // JSONB
  created_at: Date | null; // timestamptz, no NOT NULL
  version: number; // integer NOT NULL
  last_modified_by: WriterType | null; // CHECK (last_modified_by IN ('human','agent'))
  last_modified_by_user: string | null; // UUID
  external_id: string | null;
  run_id: string | null;
  purpose: EdgePurpose; // CHECK (purpose IN ('required for','supports','contradicts','related to'))
}

export interface AgentTokenRow {
  id: string; // UUID
  user_id: string; // UUID
  token_hash: string;
  label: string | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_at: Date; // timestamptz NOT NULL
}

export interface PendingMemberRow {
  graph_id: string;
  email: string;
  role: MemberRole; // CHECK (role IN ('viewer','editor'))
  created_at: Date; // timestamptz NOT NULL
}

// E16 — the graph's ONE canonical human-readable report (one row per graph).
// Mirrors schema.sql columns exactly: description/source_graph_version/run_id
// nullable, meta JSONB NOT NULL with an object CHECK, timestamps NOT NULL.
export interface ReportRow {
  graph_id: string;
  title: string;
  description: string | null;
  body: string;
  source_graph_version: number | null;
  run_id: string | null;
  meta: JsonValue;
  generated_at: Date;
  updated_at: Date;
}

// Per-graph scheduled refresh (one row per graph; graph_id PK). Mirrors
// schema.sql including the ALTER-added last_run_kind ('run' | 'dismissed' |
// null); due-ness is derived in SQL, never stored.
export interface RefreshRow {
  graph_id: string;
  interval_days: number;
  purpose: string;
  enabled: boolean;
  last_run_at: Date | null;
  last_run_summary: string | null;
  last_run_id: string | null;
  created_at: Date;
  updated_at: Date;
  last_run_kind: 'run' | 'dismissed' | null;
}

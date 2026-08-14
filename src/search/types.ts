// Search pipeline — port definitions (interfaces) for the composable spine.
// graph task #189 (P2.0); architecture in #173 §11, configs in §10.
//
// These are TypeScript interfaces, not runtime classes: the project ships ESM
// with no build step. Every concrete retriever / joiner / postprocessor /
// provider implements one of the shapes below. The pipeline (pipeline.ts)
// depends ONLY on these shapes; concrete backends are injected by the
// assembler (service.ts) from config — ports & adapters / hexagonal.
//
// The whole point of pinning the ports now, in P2.0, is that the Phase-3
// stages (cross-encoder Reranker, k-hop GraphExpander) and the Phase-2 Dense
// retriever drop in without reshaping anything here.

import type { EdgeType } from '../edgePurpose.ts';
import { EDGE_TYPES } from '../edgePurpose.ts';

/**
 * One retrieved/ranked result. The single currency the pipeline passes between
 * stages. `taskId` identifies the graph node; `score` is informational at the
 * candidate level (fusion re-ranks by POSITION, not by this score — see
 * fusion.ts), `source` names the retriever/stage that produced or last touched
 * it, `snippet` is the optional highlight payload from the lexical leg, and
 * `meta` carries stage-specific extras (field/freq/tier for lexical, distance
 * for dense, rerank logit later).
 */
export interface CandidateSnippet {
  text: string;
  ranges: Array<[number, number]>;
}

// Stage extras are deliberately open: each stage stamps its own fields
// (field/freq/tier, similarity/distance, expandHop/via, rerankScore…).
export interface CandidateMeta {
  [key: string]: unknown;
}

export interface Candidate {
  taskId: number | string;
  score: number;
  source: string;
  snippet?: CandidateSnippet;
  meta?: CandidateMeta;
}

/** The optional extras makeCandidate accepts — never arbitrary fields that
 *  could overwrite the required identity members. */
export interface CandidateExtras {
  snippet?: CandidateSnippet;
  meta?: CandidateMeta;
}

/** Stable candidate constructor so every stage emits the same shape. */
export function makeCandidate(
  taskId: number | string,
  score: number,
  source: string,
  extra: CandidateExtras = {},
): Candidate {
  return { taskId, score, source, ...extra };
}

/**
 * Per-search context handed to every stage. The corpus rides HERE (not loaded
 * by the retriever) so the same LexicalRetriever runs against an in-memory
 * fixture corpus in the eval harness and against PG-loaded rows in the route —
 * one pipeline, no drift (#173 §11 "two callers, one pipeline").
 */
export interface SearchContext {
  /** graph id (route caller) */
  gid?: string;
  /** accessible graph set for the cross-graph search (takes precedence over gid) */
  gids?: readonly string[];
  /** candidate documents (both callers populate this) */
  corpus?: Doc[];
  /** in-memory adjacency for graph expansion (eval/tests); the route path loads edges via SQL */
  edges?: SearchEdge[];
  /** the ORIGINAL user query, preserved when the query rewriter rewrote it */
  rawQuery?: string;
  /** corpus came from the chunk store — the dense retriever may ANN against task_chunks */
  corpusFromStore?: boolean;
  /** per-retriever candidate cap override */
  lexicalTopK?: number;
  denseTopK?: number;
}

/**
 * A document in the corpus — the shape the lexical ranker expects.
 */
export interface Doc {
  id: number | string;
  title?: string;
  description?: string;
  body?: string;
  createdAt?: string | number;
}

/**
 * An edge row in either accepted shape — the PG row ({source_id, target_id})
 * or the /graph map shape ({source, target}). Both flow through the same
 * expansion/selection code, which reads `source ?? source_id`.
 */
export interface SearchEdge {
  source?: number | string;
  target?: number | string;
  source_id?: number | string;
  target_id?: number | string;
  type: EdgeType;
}

/**
 * Retriever port — parallel candidate generation.
 */
export interface Retriever {
  name: string;
  retrieve(
    query: string,
    ctx: SearchContext,
  ): Candidate[] | Promise<Candidate[]>;
}

/**
 * Joiner port — fuses N ranked candidate lists into one. Strategy swappable
 * (default RRF k=60), mirroring Haystack's DocumentJoiner join_mode.
 */
export interface Joiner {
  name: string;
  fuse(
    lists: Candidate[][],
    opts?: { k?: number; weights?: number[] },
  ): Candidate[];
}

/**
 * Postprocessor port — ordered transforms over the fused list (LlamaIndex
 * node-postprocessor pattern). GraphExpander (+graph) and Reranker (Tier 2)
 * are Phase 3; their interface is this shape.
 */
export interface Postprocessor {
  name: string;
  postprocess(
    query: string,
    candidates: Candidate[],
    ctx: SearchContext,
  ): Candidate[] | Promise<Candidate[]>;
}

/**
 * EmbeddingProvider port — Tier 1 dense leg's model backend (P2.1). One HTTP
 * contract covers both local TEI and Modal; `none` disables the dense stage.
 */
export interface EmbeddingProvider {
  /** part of the index version; changing it invalidates stored vectors */
  modelId: string;
  dim: number | null;
  /** batched, L2-normalized */
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * RerankProvider port — Tier 2 cross-encoder backend (P2.1 interface; used in
 * Phase 3). Same none/local/modal/api swap as embeddings.
 */
export interface RerankProvider {
  modelId: string;
  rerank(query: string, docs: string[]): Promise<number[]>;
}

/** Known stage names — the assembler's registry keys; config validates
 *  against these so a typo is a clear error, not a silently-dropped stage. */
export const RETRIEVERS = Object.freeze(['lexical', 'dense'] as const);
export type RetrieverName = (typeof RETRIEVERS)[number];
export const POSTPROCESSORS = Object.freeze(['graphExpand', 'rerank'] as const);
export type PostprocessorName = (typeof POSTPROCESSORS)[number];
export const FUSION_MODES = Object.freeze(['rrf', 'merge', 'concat'] as const);
export type FusionMode = (typeof FUSION_MODES)[number];
export const PROVIDER_BACKENDS = Object.freeze([
  'none',
  'http',
  'local-onnx',
  'local',
  'modal',
  'api',
  'static',
] as const);
export type ProviderBackend = (typeof PROVIDER_BACKENDS)[number];

// Edge types the graphExpander may traverse — the SAME frozen tuple owned by
// src/edgePurpose.ts (the single owner of structural edge-type literals); this
// re-export keeps the historical search name without a second array.
export { EDGE_TYPES };
export type { EdgeType };

export default {
  makeCandidate,
  RETRIEVERS,
  POSTPROCESSORS,
  FUSION_MODES,
  PROVIDER_BACKENDS,
  EDGE_TYPES,
};

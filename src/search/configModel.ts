// The search config MODEL and its validation machinery — split out of
// config.ts so that module stays a focused runtime module (defaults,
// validate/assert, env parsing) while this one owns the exact validated
// model, the loose input shapes, and the per-knob narrowers that turn input
// into the model. Everything here is pure; config.ts is the only consumer.
//
// Two shape layers live here: `SearchConfigInput` is the loose, partial bag
// that arrives from a request body or env strings (every knob may be absent
// or an unchecked string) — it is the runtime-validated boundary.
// `SearchConfig` is the validated model: literal key unions for the
// registry-driven knobs, exact numbers for the caps, and only the fields
// defaultConfig() knows. The check helpers below narrow input into the
// strict model, pushing human-readable errors; when a knob is invalid the
// merged config falls back to `base` for that knob — the returned `config`
// is only ever consumed when `errors` is empty (assertConfig and the service
// constructor throw; the route 400s).

import { RETRIEVERS, POSTPROCESSORS, FUSION_MODES, PROVIDER_BACKENDS, EDGE_TYPES } from './types.ts';
import type { RetrieverName, PostprocessorName, FusionMode, ProviderBackend } from './types.ts';
import type { EdgeType } from '../edgePurpose.ts';

// ───────────────────────────── the validated model ──────────────────────────

export type LexicalRanker = 'tiered' | 'bm25';
export type QueryRewriteBackend = 'none' | 'llm' | 'fixture';
export type QueryRewriteProvider = 'anthropic' | 'groq';
export type GraphExpandMode = 'append' | 'fusion';
export type RerankInput = 'head' | 'chunk' | 'chunkdesc' | 'auto';

export interface FusionConfig {
  mode: FusionMode;
  k: number;
  weights?: number[];
}

export interface GraphExpandConfig {
  hops: number;
  maxAddedPerSeed: number;
  maxAdded: number;
  edgeTypes?: EdgeType[];
  mode?: GraphExpandMode;
}

export interface DenseConfig {
  chunkTopK: number;
}

export interface LexicalConfig {
  ranker: LexicalRanker;
}

export interface QueryRewriteConfig {
  backend: QueryRewriteBackend;
  provider?: QueryRewriteProvider;
  model?: string;
  baseUrl?: string;
}

// Transport/auth knobs shared by both provider blocks (the HTTP-contract
// backends and the in-process ones); each provider adds its own fields.
export interface ProviderBackendConfig {
  backend: ProviderBackend;
  url?: string;
  model?: string;
  token?: string;
  modalKey?: string;
  modalSecret?: string;
  timeoutMs?: number;
  retries?: number;
}

export interface EmbeddingProviderConfig extends ProviderBackendConfig {
  dim?: number;
  batchSize?: number;
  queryPrefix?: string;
  staticDir?: string;
}

export interface RerankProviderConfig extends ProviderBackendConfig {
  dtype?: string;
  input?: RerankInput;
  batchSize?: number;
  topM?: number;
  maxChars?: number;
}

export interface SearchConfig {
  retrievers: RetrieverName[];
  fusion: FusionConfig;
  postprocessors: PostprocessorName[];
  topK: number;
  providers: {
    embedding: EmbeddingProviderConfig;
    rerank: RerankProviderConfig;
  };
  graphExpand: GraphExpandConfig;
  dense: DenseConfig;
  lexical: LexicalConfig;
  queryRewrite: QueryRewriteConfig;
}

// ───────────────────────────── the unchecked input ──────────────────────────

// Every field optional and raw: HTTP bodies and env strings are JavaScript
// territory, so these admit any string where a literal union will be enforced
// at runtime by the checks below.
export interface FusionConfigInput {
  mode?: string;
  k?: number;
  weights?: number[];
}

export interface GraphExpandConfigInput {
  hops?: number;
  maxAddedPerSeed?: number;
  maxAdded?: number;
  edgeTypes?: string[];
  mode?: string;
}

export interface DenseConfigInput {
  chunkTopK?: number;
}

export interface LexicalConfigInput {
  ranker?: string;
}

export interface QueryRewriteConfigInput {
  backend?: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
}

// The union of both provider blocks' fields (dim/batchSize/queryPrefix/
// staticDir are embedding-only; dtype/input/topM/maxChars rerank-only).
export interface ProviderConfigInput {
  backend?: string;
  url?: string;
  model?: string;
  token?: string;
  modalKey?: string;
  modalSecret?: string;
  timeoutMs?: number;
  retries?: number;
  dim?: number;
  batchSize?: number;
  queryPrefix?: string;
  staticDir?: string;
  dtype?: string;
  input?: string;
  topM?: number;
  maxChars?: number;
}

export interface SearchConfigInput {
  retrievers?: string[];
  fusion?: FusionConfigInput;
  postprocessors?: string[];
  topK?: number;
  providers?: {
    embedding?: ProviderConfigInput;
    rerank?: ProviderConfigInput;
  };
  graphExpand?: GraphExpandConfigInput;
  dense?: DenseConfigInput;
  lexical?: LexicalConfigInput;
  queryRewrite?: QueryRewriteConfigInput;
}

// ───────────────────────────── narrowing machinery ──────────────────────────

export function isPlainObject<T>(v: T): v is T & Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// Vocabulary predicates — the single narrowing point for every literal knob.
function isRetrieverName(v: string): v is RetrieverName {
  return RETRIEVERS.some((known) => known === v);
}
function isPostprocessorName(v: string): v is PostprocessorName {
  return POSTPROCESSORS.some((known) => known === v);
}
function isFusionMode(v: string): v is FusionMode {
  return FUSION_MODES.some((known) => known === v);
}
function isProviderBackend(v: string): v is ProviderBackend {
  return PROVIDER_BACKENDS.some((known) => known === v);
}
function isEdgeType(v: string): v is EdgeType {
  return EDGE_TYPES.some((known) => known === v);
}
function isGraphExpandMode(v: string): v is GraphExpandMode {
  return v === 'append' || v === 'fusion';
}
function isLexicalRanker(v: string): v is LexicalRanker {
  return v === 'tiered' || v === 'bm25';
}
function isQueryRewriteBackend(v: string): v is QueryRewriteBackend {
  return v === 'none' || v === 'llm' || v === 'fixture';
}
function isQueryRewriteProvider(v: string): v is QueryRewriteProvider {
  return v === 'anthropic' || v === 'groq';
}

// Per-knob checks, in the original validation order. Each merges the raw
// input over `base`, pushes the same error messages the JS emitted, and
// returns the narrowed knob (falling back to base's value on invalid input —
// the error-path config is never consumed).
export function checkRetrievers(input: unknown, base: SearchConfig, errors: string[]): RetrieverName[] {
  const merged = input ?? base.retrievers;
  if (!Array.isArray(merged) || merged.length === 0) {
    errors.push('retrievers must be a non-empty array');
    return base.retrievers;
  }
  for (const r of merged) {
    if (!isRetrieverName(r)) errors.push(`unknown retriever "${r}" (known: ${RETRIEVERS.join(', ')})`);
  }
  return merged.filter(isRetrieverName);
}

export function checkFusion(input: unknown, base: SearchConfig, errors: string[]): FusionConfig {
  const merged: FusionConfig & Record<string, unknown> = {
    ...base.fusion,
    ...(isPlainObject(input) ? input : {}),
  };
  if (!isFusionMode(merged.mode)) {
    errors.push(`fusion.mode must be one of ${FUSION_MODES.join(', ')}`);
  }
  if (!Number.isInteger(merged.k) || merged.k < 1) {
    errors.push('fusion.k must be a positive integer');
  }
  return {
    mode: isFusionMode(merged.mode) ? merged.mode : base.fusion.mode,
    k: Number.isInteger(merged.k) && merged.k >= 1 ? merged.k : base.fusion.k,
    ...(merged.weights ? { weights: merged.weights } : {}),
  };
}

export function checkPostprocessors(input: unknown, base: SearchConfig, errors: string[]): PostprocessorName[] {
  const merged = input ?? base.postprocessors;
  if (!Array.isArray(merged)) {
    errors.push('postprocessors must be an array');
    return base.postprocessors;
  }
  for (const p of merged) {
    if (!isPostprocessorName(p)) errors.push(`unknown postprocessor "${p}" (known: ${POSTPROCESSORS.join(', ')})`);
  }
  return merged.filter(isPostprocessorName);
}

export function checkTopK(input: unknown, base: SearchConfig, errors: string[]): number {
  const merged = input ?? base.topK;
  if (typeof merged !== 'number' || !Number.isInteger(merged) || merged < 1) {
    errors.push('topK must be a positive integer');
  }
  return typeof merged === 'number' && Number.isInteger(merged) && merged >= 1 ? merged : base.topK;
}

export function checkGraphExpand(input: unknown, base: SearchConfig, errors: string[]): GraphExpandConfig {
  const merged: GraphExpandConfig & Record<string, unknown> = {
    ...base.graphExpand,
    ...(isPlainObject(input) ? input : {}),
  };
  // graphExpand caps must be positive integers; edgeTypes (optional) a subset
  // of the real edge types so a typo'd type can't silently match nothing.
  for (const key of ['hops', 'maxAddedPerSeed', 'maxAdded'] as const) {
    const v = merged[key];
    if (!Number.isInteger(v) || v < 1) errors.push(`graphExpand.${key} must be a positive integer`);
  }
  if (merged.mode !== undefined && !isGraphExpandMode(merged.mode)) {
    errors.push('graphExpand.mode must be one of append, fusion');
  }
  if (merged.edgeTypes !== undefined) {
    if (!Array.isArray(merged.edgeTypes)) {
      errors.push('graphExpand.edgeTypes must be an array');
    } else {
      for (const t of merged.edgeTypes) {
        if (!isEdgeType(t)) errors.push(`graphExpand.edgeTypes has unknown type "${t}" (known: ${EDGE_TYPES.join(', ')})`);
      }
    }
  }
  return {
    hops: Number.isInteger(merged.hops) && merged.hops >= 1 ? merged.hops : base.graphExpand.hops,
    maxAddedPerSeed:
      Number.isInteger(merged.maxAddedPerSeed) && merged.maxAddedPerSeed >= 1
        ? merged.maxAddedPerSeed
        : base.graphExpand.maxAddedPerSeed,
    maxAdded: Number.isInteger(merged.maxAdded) && merged.maxAdded >= 1 ? merged.maxAdded : base.graphExpand.maxAdded,
    ...(merged.edgeTypes !== undefined && Array.isArray(merged.edgeTypes)
      ? { edgeTypes: merged.edgeTypes.filter(isEdgeType) }
      : {}),
    ...(merged.mode !== undefined
      ? { mode: isGraphExpandMode(merged.mode) ? merged.mode : base.graphExpand.mode }
      : {}),
  };
}

export function checkDense(input: unknown, base: SearchConfig, errors: string[]): DenseConfig {
  const merged: DenseConfig & Record<string, unknown> = {
    ...base.dense,
    ...(isPlainObject(input) ? input : {}),
  };
  if (!Number.isInteger(merged.chunkTopK) || merged.chunkTopK < 1) {
    errors.push('dense.chunkTopK must be a positive integer');
  }
  return {
    chunkTopK: Number.isInteger(merged.chunkTopK) && merged.chunkTopK >= 1 ? merged.chunkTopK : base.dense.chunkTopK,
  };
}

export function checkLexical(input: unknown, base: SearchConfig, errors: string[]): LexicalConfig {
  const merged: LexicalConfig & Record<string, unknown> = {
    ...base.lexical,
    ...(isPlainObject(input) ? input : {}),
  };
  if (!isLexicalRanker(merged.ranker)) {
    errors.push('lexical.ranker must be one of tiered, bm25');
  }
  return { ranker: isLexicalRanker(merged.ranker) ? merged.ranker : base.lexical.ranker };
}

export function checkQueryRewrite(input: unknown, base: SearchConfig, errors: string[]): QueryRewriteConfig {
  const merged: QueryRewriteConfig & Record<string, unknown> = {
    ...base.queryRewrite,
    ...(isPlainObject(input) ? input : {}),
  };
  if (!isQueryRewriteBackend(merged.backend)) {
    errors.push('queryRewrite.backend must be one of none, llm, fixture');
  }
  if (merged.provider !== undefined && !isQueryRewriteProvider(merged.provider)) {
    errors.push('queryRewrite.provider must be one of anthropic, groq');
  }
  const provider = merged.provider !== undefined && isQueryRewriteProvider(merged.provider)
    ? merged.provider
    : (merged.provider !== undefined ? base.queryRewrite.provider : undefined);
  return {
    backend: isQueryRewriteBackend(merged.backend) ? merged.backend : base.queryRewrite.backend,
    ...(provider !== undefined ? { provider } : {}),
    ...(merged.model ? { model: merged.model } : {}),
    ...(merged.baseUrl ? { baseUrl: merged.baseUrl } : {}),
  };
}

// Provider blocks share one checked knob (backend); the rest of the merged
// block rides along untouched. Invalid input falls back to the base backend
// (error-path only — see the file header).
export function mergeProviderConfig(
  label: string,
  input: unknown,
  base: EmbeddingProviderConfig | RerankProviderConfig,
  errors: string[],
): EmbeddingProviderConfig | RerankProviderConfig {
  const merged: (EmbeddingProviderConfig | RerankProviderConfig) & Record<string, unknown> = {
    ...base,
    ...(isPlainObject(input) ? input : {}),
  };
  if (merged.backend !== undefined && !isProviderBackend(merged.backend)) {
    errors.push(`providers.${label}.backend must be one of ${PROVIDER_BACKENDS.join(', ')}`);
  }
  return {
    ...merged,
    backend: isProviderBackend(merged.backend) ? merged.backend : base.backend,
  };
}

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

import {
  RETRIEVERS,
  POSTPROCESSORS,
  FUSION_MODES,
  PROVIDER_BACKENDS,
  EDGE_TYPES,
} from './types.ts';
import type {
  RetrieverName,
  PostprocessorName,
  FusionMode,
  ProviderBackend,
} from './types.ts';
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

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}

function objectInput(input: unknown): Record<string, unknown> {
  return isPlainObject(input) ? input : {};
}

function hasOwn(input: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key);
}

function fieldValue(
  input: Record<string, unknown>,
  key: string,
  fallback: unknown,
): unknown {
  return hasOwn(input, key) ? input[key] : fallback;
}

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNumberArray(v: unknown): v is number[] {
  return isUnknownArray(v) && v.every(isFiniteNumber);
}

function checkOptional<T>(
  label: string,
  value: unknown,
  fallback: T | undefined,
  predicate: (value: unknown) => value is T,
  expected: string,
  errors: string[],
): T | undefined {
  if (value === undefined) return undefined;
  if (!predicate(value)) {
    errors.push(`${label} must be ${expected}`);
    return fallback;
  }
  return value;
}

function checkRequired<T>(
  label: string,
  value: unknown,
  fallback: T,
  predicate: (value: unknown) => value is T,
  expected: string,
  errors: string[],
): T {
  if (predicate(value)) return value;
  errors.push(`${label} must be ${expected}`);
  return fallback;
}

// Vocabulary predicates — the single narrowing point for every literal knob.
function isRetrieverName(v: unknown): v is RetrieverName {
  return isString(v) && RETRIEVERS.some((known) => known === v);
}
function isPostprocessorName(v: unknown): v is PostprocessorName {
  return isString(v) && POSTPROCESSORS.some((known) => known === v);
}
function isFusionMode(v: unknown): v is FusionMode {
  return isString(v) && FUSION_MODES.some((known) => known === v);
}
function isProviderBackend(v: unknown): v is ProviderBackend {
  return isString(v) && PROVIDER_BACKENDS.some((known) => known === v);
}
function isEdgeType(v: unknown): v is EdgeType {
  return isString(v) && EDGE_TYPES.some((known) => known === v);
}
function isGraphExpandMode(v: unknown): v is GraphExpandMode {
  return v === 'append' || v === 'fusion';
}
function isLexicalRanker(v: unknown): v is LexicalRanker {
  return v === 'tiered' || v === 'bm25';
}
function isQueryRewriteBackend(v: unknown): v is QueryRewriteBackend {
  return v === 'none' || v === 'llm' || v === 'fixture';
}
function isQueryRewriteProvider(v: unknown): v is QueryRewriteProvider {
  return v === 'anthropic' || v === 'groq';
}
function isRerankInput(v: unknown): v is RerankInput {
  return v === 'head' || v === 'chunk' || v === 'chunkdesc' || v === 'auto';
}

// Per-knob checks, in the original validation order. Each narrows raw input
// field-by-field, pushes the same error messages the JS emitted, and returns
// an exact result (falling back to base's value on invalid input — the
// error-path config is never consumed).
export function checkRetrievers(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): RetrieverName[] {
  const merged = input ?? base.retrievers;
  if (!isUnknownArray(merged) || merged.length === 0) {
    errors.push('retrievers must be a non-empty array');
    return base.retrievers;
  }
  for (const r of merged) {
    if (!isRetrieverName(r))
      errors.push(`unknown retriever "${r}" (known: ${RETRIEVERS.join(', ')})`);
  }
  return merged.filter(isRetrieverName);
}

export function checkFusion(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): FusionConfig {
  const inputObject = objectInput(input);
  const mode = checkRequired(
    'fusion.mode',
    fieldValue(inputObject, 'mode', base.fusion.mode),
    base.fusion.mode,
    isFusionMode,
    `one of ${FUSION_MODES.join(', ')}`,
    errors,
  );
  const kValue = fieldValue(inputObject, 'k', base.fusion.k);
  const k = isPositiveInteger(kValue)
    ? kValue
    : (errors.push('fusion.k must be a positive integer'), base.fusion.k);
  const weights = checkOptional(
    'fusion.weights',
    fieldValue(inputObject, 'weights', base.fusion.weights),
    base.fusion.weights,
    isNumberArray,
    'an array of numbers',
    errors,
  );
  return {
    mode,
    k,
    ...(weights !== undefined ? { weights } : {}),
  };
}

export function checkPostprocessors(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): PostprocessorName[] {
  const merged = input ?? base.postprocessors;
  if (!isUnknownArray(merged)) {
    errors.push('postprocessors must be an array');
    return base.postprocessors;
  }
  for (const p of merged) {
    if (!isPostprocessorName(p))
      errors.push(
        `unknown postprocessor "${p}" (known: ${POSTPROCESSORS.join(', ')})`,
      );
  }
  return merged.filter(isPostprocessorName);
}

export function checkTopK(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): number {
  const merged = input ?? base.topK;
  if (!isPositiveInteger(merged)) {
    errors.push('topK must be a positive integer');
  }
  return isPositiveInteger(merged) ? merged : base.topK;
}

export function checkGraphExpand(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): GraphExpandConfig {
  const inputObject = objectInput(input);
  const hopsValue = fieldValue(inputObject, 'hops', base.graphExpand.hops);
  const maxAddedPerSeedValue = fieldValue(
    inputObject,
    'maxAddedPerSeed',
    base.graphExpand.maxAddedPerSeed,
  );
  const maxAddedValue = fieldValue(
    inputObject,
    'maxAdded',
    base.graphExpand.maxAdded,
  );
  const edgeTypesValue = fieldValue(
    inputObject,
    'edgeTypes',
    base.graphExpand.edgeTypes,
  );
  const modeValue = fieldValue(inputObject, 'mode', base.graphExpand.mode);
  // graphExpand caps must be positive integers; edgeTypes (optional) a subset
  // of the real edge types so a typo'd type can't silently match nothing.
  for (const key of ['hops', 'maxAddedPerSeed', 'maxAdded'] as const) {
    const v =
      key === 'hops'
        ? hopsValue
        : key === 'maxAddedPerSeed'
          ? maxAddedPerSeedValue
          : maxAddedValue;
    if (!isPositiveInteger(v))
      errors.push(`graphExpand.${key} must be a positive integer`);
  }
  if (modeValue !== undefined && !isGraphExpandMode(modeValue)) {
    errors.push('graphExpand.mode must be one of append, fusion');
  }
  if (edgeTypesValue !== undefined) {
    if (!isUnknownArray(edgeTypesValue)) {
      errors.push('graphExpand.edgeTypes must be an array');
    } else {
      for (const t of edgeTypesValue) {
        if (!isEdgeType(t))
          errors.push(
            `graphExpand.edgeTypes has unknown type "${t}" (known: ${EDGE_TYPES.join(', ')})`,
          );
      }
    }
  }
  return {
    hops: isPositiveInteger(hopsValue) ? hopsValue : base.graphExpand.hops,
    maxAddedPerSeed: isPositiveInteger(maxAddedPerSeedValue)
      ? maxAddedPerSeedValue
      : base.graphExpand.maxAddedPerSeed,
    maxAdded: isPositiveInteger(maxAddedValue)
      ? maxAddedValue
      : base.graphExpand.maxAdded,
    ...(edgeTypesValue !== undefined && isUnknownArray(edgeTypesValue)
      ? { edgeTypes: edgeTypesValue.filter(isEdgeType) }
      : {}),
    ...(modeValue !== undefined
      ? {
          mode: isGraphExpandMode(modeValue)
            ? modeValue
            : base.graphExpand.mode,
        }
      : {}),
  };
}

export function checkDense(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): DenseConfig {
  const chunkTopK = fieldValue(
    objectInput(input),
    'chunkTopK',
    base.dense.chunkTopK,
  );
  if (!isPositiveInteger(chunkTopK)) {
    errors.push('dense.chunkTopK must be a positive integer');
  }
  return {
    chunkTopK: isPositiveInteger(chunkTopK) ? chunkTopK : base.dense.chunkTopK,
  };
}

export function checkLexical(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): LexicalConfig {
  const ranker = fieldValue(objectInput(input), 'ranker', base.lexical.ranker);
  if (!isLexicalRanker(ranker)) {
    errors.push('lexical.ranker must be one of tiered, bm25');
  }
  return { ranker: isLexicalRanker(ranker) ? ranker : base.lexical.ranker };
}

export function checkQueryRewrite(
  input: unknown,
  base: SearchConfig,
  errors: string[],
): QueryRewriteConfig {
  const inputObject = objectInput(input);
  const backend = checkRequired(
    'queryRewrite.backend',
    fieldValue(inputObject, 'backend', base.queryRewrite.backend),
    base.queryRewrite.backend,
    isQueryRewriteBackend,
    'one of none, llm, fixture',
    errors,
  );
  const provider = checkOptional(
    'queryRewrite.provider',
    fieldValue(inputObject, 'provider', base.queryRewrite.provider),
    base.queryRewrite.provider,
    isQueryRewriteProvider,
    'one of anthropic, groq',
    errors,
  );
  const model = checkOptional(
    'queryRewrite.model',
    fieldValue(inputObject, 'model', base.queryRewrite.model),
    base.queryRewrite.model,
    isString,
    'a string',
    errors,
  );
  const baseUrl = checkOptional(
    'queryRewrite.baseUrl',
    fieldValue(inputObject, 'baseUrl', base.queryRewrite.baseUrl),
    base.queryRewrite.baseUrl,
    isString,
    'a string',
    errors,
  );
  return {
    backend,
    ...(provider !== undefined ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

// Provider blocks share the transport/auth fields, but each public checker
// explicitly adds only the fields supported by that provider's contract.
function checkProviderBackend(
  label: string,
  input: Record<string, unknown>,
  base: ProviderBackendConfig,
  errors: string[],
): ProviderBackendConfig {
  const backendValue = fieldValue(input, 'backend', base.backend);
  if (backendValue !== undefined && !isProviderBackend(backendValue)) {
    errors.push(
      `providers.${label}.backend must be one of ${PROVIDER_BACKENDS.join(', ')}`,
    );
  }
  const backend = isProviderBackend(backendValue) ? backendValue : base.backend;
  const url = checkOptional(
    `providers.${label}.url`,
    fieldValue(input, 'url', base.url),
    base.url,
    isString,
    'a string',
    errors,
  );
  const model = checkOptional(
    `providers.${label}.model`,
    fieldValue(input, 'model', base.model),
    base.model,
    isString,
    'a string',
    errors,
  );
  const token = checkOptional(
    `providers.${label}.token`,
    fieldValue(input, 'token', base.token),
    base.token,
    isString,
    'a string',
    errors,
  );
  const modalKey = checkOptional(
    `providers.${label}.modalKey`,
    fieldValue(input, 'modalKey', base.modalKey),
    base.modalKey,
    isString,
    'a string',
    errors,
  );
  const modalSecret = checkOptional(
    `providers.${label}.modalSecret`,
    fieldValue(input, 'modalSecret', base.modalSecret),
    base.modalSecret,
    isString,
    'a string',
    errors,
  );
  const timeoutMs = checkOptional(
    `providers.${label}.timeoutMs`,
    fieldValue(input, 'timeoutMs', base.timeoutMs),
    base.timeoutMs,
    isFiniteNumber,
    'a number',
    errors,
  );
  const retries = checkOptional(
    `providers.${label}.retries`,
    fieldValue(input, 'retries', base.retries),
    base.retries,
    isFiniteNumber,
    'a number',
    errors,
  );
  return {
    backend,
    ...(url !== undefined ? { url } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(modalKey !== undefined ? { modalKey } : {}),
    ...(modalSecret !== undefined ? { modalSecret } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(retries !== undefined ? { retries } : {}),
  };
}

export function checkEmbeddingProvider(
  input: unknown,
  base: EmbeddingProviderConfig,
  errors: string[],
): EmbeddingProviderConfig {
  const inputObject = objectInput(input);
  const common = checkProviderBackend('embedding', inputObject, base, errors);
  const dim = checkOptional(
    'providers.embedding.dim',
    fieldValue(inputObject, 'dim', base.dim),
    base.dim,
    isFiniteNumber,
    'a number',
    errors,
  );
  const batchSize = checkOptional(
    'providers.embedding.batchSize',
    fieldValue(inputObject, 'batchSize', base.batchSize),
    base.batchSize,
    isFiniteNumber,
    'a number',
    errors,
  );
  const queryPrefix = checkOptional(
    'providers.embedding.queryPrefix',
    fieldValue(inputObject, 'queryPrefix', base.queryPrefix),
    base.queryPrefix,
    isString,
    'a string',
    errors,
  );
  const staticDir = checkOptional(
    'providers.embedding.staticDir',
    fieldValue(inputObject, 'staticDir', base.staticDir),
    base.staticDir,
    isString,
    'a string',
    errors,
  );
  return {
    ...common,
    ...(dim !== undefined ? { dim } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(queryPrefix !== undefined ? { queryPrefix } : {}),
    ...(staticDir !== undefined ? { staticDir } : {}),
  };
}

export function checkRerankProvider(
  input: unknown,
  base: RerankProviderConfig,
  errors: string[],
): RerankProviderConfig {
  const inputObject = objectInput(input);
  const common = checkProviderBackend('rerank', inputObject, base, errors);
  const dtype = checkOptional(
    'providers.rerank.dtype',
    fieldValue(inputObject, 'dtype', base.dtype),
    base.dtype,
    isString,
    'a string',
    errors,
  );
  const inputMode = checkOptional(
    'providers.rerank.input',
    fieldValue(inputObject, 'input', base.input),
    base.input,
    isRerankInput,
    'one of head, chunk, chunkdesc, auto',
    errors,
  );
  const batchSize = checkOptional(
    'providers.rerank.batchSize',
    fieldValue(inputObject, 'batchSize', base.batchSize),
    base.batchSize,
    isFiniteNumber,
    'a number',
    errors,
  );
  const topM = checkOptional(
    'providers.rerank.topM',
    fieldValue(inputObject, 'topM', base.topM),
    base.topM,
    isFiniteNumber,
    'a number',
    errors,
  );
  const maxChars = checkOptional(
    'providers.rerank.maxChars',
    fieldValue(inputObject, 'maxChars', base.maxChars),
    base.maxChars,
    isFiniteNumber,
    'a number',
    errors,
  );
  return {
    ...common,
    ...(dtype !== undefined ? { dtype } : {}),
    ...(inputMode !== undefined ? { input: inputMode } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(topM !== undefined ? { topM } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
}

// Search pipeline configuration — declarative, validated, defaulted (#173 §11
// "Config"). One config object → one pipeline. The self-host story is that
// capability is CONFIG, not code: the default runs anywhere with zero setup
// (Tier-0 lexical, no model); dense/rerank light up by configuring providers.
//
// 12-factor: `configFromEnv()` reads the EMBEDDING_*/RERANK_* env into the same
// shape, so an operator swaps the local-VM backend for Modal with an env change
// and no code change (#173 §10).
//
// The config MODEL (the exact validated `SearchConfig` shape, the loose
// `SearchConfigInput` bag, and the per-knob narrowing helpers) lives in
// configModel.ts; this module is the runtime face: defaultConfig(),
// validateConfig()/assertConfig(), configFromEnv(), and SearchConfigError.

import {
  checkDense,
  checkFusion,
  checkGraphExpand,
  checkLexical,
  checkPostprocessors,
  checkQueryRewrite,
  checkRetrievers,
  checkTopK,
  checkEmbeddingProvider,
  checkRerankProvider,
  isPlainObject,
} from './configModel.ts';
import type { SearchConfig, SearchConfigInput } from './configModel.ts';

/**
 * The boring default: Tier-0 lexical only (BM25), RRF joiner, top-K 10, no
 * model providers. Runs anywhere. graphExpand + rerank are Phase-3
 * postprocessors — the registry/ports accept them now (so config can name
 * them), but the default leaves them off until they're implemented.
 *
 * @returns {SearchConfig} a fresh, mutable default config
 */
export function defaultConfig(): SearchConfig {
  return {
    retrievers: ['lexical'],
    fusion: { mode: 'rrf', k: 60 },
    postprocessors: [],
    topK: 10,
    providers: {
      embedding: { backend: 'none' },
      rerank: { backend: 'none' },
    },
    // graphExpand knobs (#197). Carried even when the stage is off so enabling
    // it (postprocessors:['graphExpand']) inherits sane caps; the stage reads
    // these from config.graphExpand. hops=1 is the cheap, high-precision layer;
    // the caps bound fan-out so a hub node can't flood the list.
    graphExpand: { hops: 1, maxAddedPerSeed: 5, maxAdded: 50 },
    // Dense-leg knobs (#226). chunkTopK = how many CHUNKS the ANN query pulls
    // before the max-pool collapse to nodes; counted in chunks, deliberately
    // allowed to exceed the node top-K so one chunk-heavy node can't crowd
    // distinct nodes out of the pool (#190 spec).
    dense: { chunkTopK: 50 },
    // Lexical-leg ranker (#228): 'bm25' (IDF + length norm + OR semantics — the
    // default since #228/E6 measured it Tier-0 MAP 0.31→0.68 on real notes and
    // the fused list became the strongest ranker we have) or 'tiered'
    // (field-tiered substring AND — the original, kept for substring-exact UX).
    lexical: { ranker: 'bm25' },
    // Pre-retrieval query rewriter (#436/E11): 'none' (default) runs no rewrite;
    // 'llm' rewrites the query via an Anthropic call before the legs run;
    // 'fixture' uses a precomputed map (eval/tests). See queryRewrite.ts.
    queryRewrite: { backend: 'none' },
  };
}

/** Every top-level key a config may carry — the allow-list for the
 *  unknown-key check below. Kept adjacent to defaultConfig(), whose shape it
 *  mirrors: a new knob must appear in both. */
const CONFIG_KEYS: string[] = [
  'retrievers',
  'fusion',
  'postprocessors',
  'topK',
  'providers',
  'graphExpand',
  'dense',
  'lexical',
  'queryRewrite',
];

/**
 * Validate a config object. Returns `{ config, errors }` — `config` is the
 * input normalized over `base`, `errors` is a (possibly empty) array of
 * human-readable messages. Callers decide whether to throw (route: 400) or
 * fall back (service: default). Unknown stage NAMES — and unknown top-level
 * KEYS — are errors here rather than silently dropped, so a typo surfaces
 * loudly; a known-but-unimplemented stage is the pipeline's
 * graceful-degradation concern, not config's.
 *
 * `base` is what an OMITTED key falls back to, and passing the right one is
 * load-bearing: the library default is deliberately Tier-0 (lexical only, no
 * providers, topK 10), so validating a partial request config against it
 * silently strips whatever the DEPLOYMENT enabled via configFromEnv — the
 * dense leg, graph expansion, the tuned top-K. Routes serving a live
 * deployment must pass that deployment's config as the base (see
 * routes/search.ts); only a caller that genuinely wants the vanilla shape
 * (tests, a self-host smoke run) should take the default.
 *
 * The input is `unknown` on purpose: request-body configs are unchecked until
 * they reach this validator (non-objects get the 'config must be an object'
 * error below; each knob is narrowed by its check helper).
 */
export function validateConfig(
  input: unknown = {},
  base: SearchConfig = defaultConfig(),
): { config: SearchConfig; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { config: base, errors: ['config must be an object'] };
  }

  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.includes(key)) {
      errors.push(
        `unknown config key "${key}" (known: ${CONFIG_KEYS.join(', ')})`,
      );
    }
  }

  // Check each knob in the original validation order; every helper pushes its
  // own messages and returns the narrowed knob (see configModel.ts).
  const retrievers = checkRetrievers(input.retrievers, base, errors);
  const fusion = checkFusion(input.fusion, base, errors);
  const postprocessors = checkPostprocessors(
    input.postprocessors,
    base,
    errors,
  );
  const topK = checkTopK(input.topK, base, errors);
  const graphExpand = checkGraphExpand(input.graphExpand, base, errors);
  const dense = checkDense(input.dense, base, errors);
  const lexical = checkLexical(input.lexical, base, errors);
  const queryRewrite = checkQueryRewrite(input.queryRewrite, base, errors);
  const providersInput = isPlainObject(input.providers)
    ? input.providers
    : undefined;
  const providers = {
    embedding: checkEmbeddingProvider(
      isPlainObject(providersInput) ? providersInput.embedding : undefined,
      base.providers.embedding,
      errors,
    ),
    rerank: checkRerankProvider(
      isPlainObject(providersInput) ? providersInput.rerank : undefined,
      base.providers.rerank,
      errors,
    ),
  };

  return {
    config: {
      retrievers,
      fusion,
      postprocessors,
      topK,
      providers,
      graphExpand,
      dense,
      lexical,
      queryRewrite,
    },
    errors,
  };
}

/** The config-validation failure: 400-tagged, with the message list. Declared
 *  here (its owning module) so assertConfig and the service constructor share
 *  one shape; routes narrow it via `err.status === 400`. */
export class SearchConfigError extends Error {
  status: number;
  errors: string[];
  constructor(message: string, errors: string[]) {
    super(message);
    this.status = 400;
    this.errors = errors;
  }
}

/** Throwing variant for callers that treat a bad config as fatal. `base` has
 *  the same meaning (and the same footgun) as in validateConfig. `input` is
 *  unchecked (route-body) territory: undefined/null validate as the base, and
 *  anything else is narrowed by validateConfig, which 400s non-objects.
 */
export function assertConfig(
  input: unknown,
  base: SearchConfig = defaultConfig(),
): SearchConfig {
  const { config, errors } = validateConfig(input, base);
  if (errors.length) {
    throw new SearchConfigError(
      `invalid search config: ${errors.join('; ')}`,
      errors,
    );
  }
  return config;
}

/**
 * Build a config from environment variables (12-factor). The default stays
 * Tier-0 lexical; dense is added only when an embedding backend other than
 * `none` is configured. This is the seam P2.1/P2.2/P2.3/P2.4 hang the real
 * providers off of — no code change to swap local-VM ⇄ Modal, just env.
 *
 *   EMBEDDING_BACKEND   none | http | local-onnx | static   (default none)
 *   EMBEDDING_URL       provider endpoint (http backend)
 *   EMBEDDING_MODEL     model id (part of the index version); for the static
 *                       backend this is the GTSE artifact basename (default
 *                       static-retrieval-mrl-en-v1-int8-d256)
 *   EMBEDDING_STATIC_DIR  static backend: artifact directory (default
 *                       <repo>/models/static; run scripts/fetch-static-model.mjs)
 *   EMBEDDING_DIM       vector dimension
 *   EMBEDDING_TIMEOUT_MS  per-request timeout (default 10000; raise for cold/remote backends)
 *   EMBEDDING_RETRIES   bounded retries on timeout/5xx (default 2)
 *   EMBEDDING_BATCH     embed batch size (default 64; lower for long docs)
 *   EMBEDDING_QUERY_PREFIX  instruction prepended to the QUERY before
 *                       embedding (never to indexed chunks — no reindex
 *                       needed). bge-*-v1.5 was trained with "Represent this
 *                       sentence for searching relevant passages: " (#224).
 *                       Default '' (off).
 *   RERANK_BACKEND/URL/MODEL  same shape, Tier-2 cross-encoder; setting a
 *                       backend enables the rerank postprocessor
 *   RERANK_TIMEOUT_MS/RETRIES  transport knobs (cold/remote GPU reranker)
 *   RERANK_TOPM         how many fused hits to rerank (default 50 — measured
 *                       better recall than 20 at ~same cost with the default
 *                       TinyBERT @ 512 chars; see #198)
 *   RERANK_DTYPE        local-onnx weights variant: q8 (default) | fp32
 *   RERANK_INPUT        head (default) | chunk | chunkdesc | auto — what the
 *                       cross-encoder reads: the doc head, the candidate's
 *                       matched passage headed by the title, or auto (head
 *                       for docs that fit maxChars, chunk for longer) (#227)
 *   GRAPH_EXPAND        1/true (or any GRAPH_EXPAND_* knob) enables k-hop
 *                       graph expansion — the recall lever, no model (#197)
 *   GRAPH_EXPAND_HOPS / _MAX_PER_SEED / _MAX  BFS depth + fan-out caps
 *   GRAPH_EXPAND_EDGE_TYPES  comma list to restrict traversal (default: all)
 *   GRAPH_EXPAND_MODE   append (default) | fusion — append = below the fused
 *                       floor (#197 guard); fusion = RRF-merge neighbours by
 *                       seed mass so they compete for positions (#231/E10)
 *   LEXICAL_RANKER      tiered (default) | bm25 — Tier-0 scoring algorithm
 *                       (#228); the instant typing preview always uses tiered
 *   DENSE_CHUNK_TOPK    ANN chunk pool size before the node collapse (default
 *                       50; raise so chunk-heavy nodes can't crowd the pool,
 *                       #226 — node top-K stays 50 regardless)
 *   SEARCH_TOPK         final top-K (default 10)
 *
 * The env values are raw strings, so the built bag is validated through the
 * same checks the request path uses. When the env is valid the returned value
 * is the exact validated model; when it isn't, the raw bag is returned
 * unchanged so the original failure modes survive (an unknown backend throws
 * from the provider factory at boot; an unknown ranker degrades silently).
 */
// Auth credentials for a provider, read with a per-provider prefix so embedding
// and rerank can point at different backends. Modal proxy-auth (key+secret) or
// a bearer token; the provider picks the header from whichever is set (#173
// §10). MODAL_KEY/MODAL_SECRET act as a shared fallback so a single Modal app
// secret serves both providers without repeating it.
function authFromEnv(
  env: NodeJS.ProcessEnv,
  prefix: string,
): { token?: string; modalKey?: string; modalSecret?: string } {
  const out: { token?: string; modalKey?: string; modalSecret?: string } = {};
  const token = env[`${prefix}_TOKEN`];
  const modalKey = env[`${prefix}_MODAL_KEY`] || env.MODAL_KEY;
  const modalSecret = env[`${prefix}_MODAL_SECRET`] || env.MODAL_SECRET;
  if (token) out.token = token;
  if (modalKey) out.modalKey = modalKey;
  if (modalSecret) out.modalSecret = modalSecret;
  return out;
}

export function configFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SearchConfigInput {
  const cfg: SearchConfigInput = defaultConfig();

  const embBackend = env.EMBEDDING_BACKEND || 'none';
  cfg.providers = {
    embedding: {
      backend: embBackend,
      ...(env.EMBEDDING_URL ? { url: env.EMBEDDING_URL } : {}),
      ...(env.EMBEDDING_MODEL ? { model: env.EMBEDDING_MODEL } : {}),
      ...(env.EMBEDDING_DIM ? { dim: Number(env.EMBEDDING_DIM) } : {}),
      // Transport knobs: a cold/remote backend (e.g. Modal scaled-to-zero, or a
      // large corpus index batch) can blow past the 10s default and silently
      // degrade to lexical. Let operators raise the ceiling per deployment.
      ...(env.EMBEDDING_TIMEOUT_MS
        ? { timeoutMs: Number(env.EMBEDDING_TIMEOUT_MS) }
        : {}),
      ...(env.EMBEDDING_RETRIES
        ? { retries: Number(env.EMBEDDING_RETRIES) }
        : {}),
      ...(env.EMBEDDING_BATCH
        ? { batchSize: Number(env.EMBEDDING_BATCH) }
        : {}),
      ...(env.EMBEDDING_QUERY_PREFIX
        ? { queryPrefix: env.EMBEDDING_QUERY_PREFIX }
        : {}),
      ...(env.EMBEDDING_STATIC_DIR
        ? { staticDir: env.EMBEDDING_STATIC_DIR }
        : {}),
      ...authFromEnv(env, 'EMBEDDING'),
    },
    rerank: cfg.providers?.rerank ?? { backend: 'none' },
  };
  if (embBackend !== 'none' && !cfg.retrievers?.includes('dense')) {
    cfg.retrievers?.push('dense');
  }

  // Graph expansion (#197): the recall lever, off by default. GRAPH_EXPAND
  // (1/true) — or simply setting any GRAPH_EXPAND_* knob — lights up the
  // postprocessor. Pushed BEFORE rerank below so when both are on the order is
  // graphExpand → rerank (expand the pool, then rerank what's in it; #197).
  const geOn =
    ['1', 'true', 'yes'].includes(
      String(env.GRAPH_EXPAND || '').toLowerCase(),
    ) ||
    env.GRAPH_EXPAND_HOPS ||
    env.GRAPH_EXPAND_MAX_PER_SEED ||
    env.GRAPH_EXPAND_MAX ||
    env.GRAPH_EXPAND_EDGE_TYPES;
  if (geOn) {
    if (env.GRAPH_EXPAND_HOPS)
      cfg.graphExpand = {
        ...cfg.graphExpand,
        hops: Number(env.GRAPH_EXPAND_HOPS),
      };
    if (env.GRAPH_EXPAND_MAX_PER_SEED) {
      cfg.graphExpand = {
        ...cfg.graphExpand,
        maxAddedPerSeed: Number(env.GRAPH_EXPAND_MAX_PER_SEED),
      };
    }
    if (env.GRAPH_EXPAND_MAX)
      cfg.graphExpand = {
        ...cfg.graphExpand,
        maxAdded: Number(env.GRAPH_EXPAND_MAX),
      };
    if (env.GRAPH_EXPAND_EDGE_TYPES) {
      cfg.graphExpand = {
        ...cfg.graphExpand,
        edgeTypes: env.GRAPH_EXPAND_EDGE_TYPES.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
    if (env.GRAPH_EXPAND_MODE)
      cfg.graphExpand = { ...cfg.graphExpand, mode: env.GRAPH_EXPAND_MODE };
    if (!cfg.postprocessors?.includes('graphExpand'))
      cfg.postprocessors?.push('graphExpand');
  }

  const rrBackend = env.RERANK_BACKEND || 'none';
  cfg.providers = {
    ...cfg.providers,
    rerank: {
      backend: rrBackend,
      ...(env.RERANK_URL ? { url: env.RERANK_URL } : {}),
      ...(env.RERANK_MODEL ? { model: env.RERANK_MODEL } : {}),
      ...(env.RERANK_DTYPE ? { dtype: env.RERANK_DTYPE } : {}),
      ...(env.RERANK_INPUT ? { input: env.RERANK_INPUT } : {}),
      ...(env.RERANK_TIMEOUT_MS
        ? { timeoutMs: Number(env.RERANK_TIMEOUT_MS) }
        : {}),
      ...(env.RERANK_RETRIES ? { retries: Number(env.RERANK_RETRIES) } : {}),
      ...(env.RERANK_TOPM ? { topM: Number(env.RERANK_TOPM) } : {}),
      ...(env.RERANK_MAXCHARS ? { maxChars: Number(env.RERANK_MAXCHARS) } : {}),
      ...authFromEnv(env, 'RERANK'),
    },
  };
  // Tier-2 cross-encoder rerank: configuring a backend lights up the rerank
  // postprocessor (the slot is implemented; #173 §2/§11). `none` leaves it off.
  if (rrBackend !== 'none' && !cfg.postprocessors?.includes('rerank')) {
    cfg.postprocessors?.push('rerank');
  }

  if (env.DENSE_CHUNK_TOPK)
    cfg.dense = { ...cfg.dense, chunkTopK: Number(env.DENSE_CHUNK_TOPK) };

  if (env.LEXICAL_RANKER)
    cfg.lexical = { ...cfg.lexical, ranker: env.LEXICAL_RANKER };

  // Pre-retrieval query rewrite (#436/E11): QUERY_REWRITE=llm turns it on.
  // QUERY_REWRITE_PROVIDER picks the wire format (anthropic|groq, default
  // anthropic); the llm backend reads that provider's key (ANTHROPIC_API_KEY /
  // GROQ_API_KEY) at call time and falls back to the raw query if it's missing,
  // so enabling without a key is a safe no-op.
  if (env.QUERY_REWRITE) {
    cfg.queryRewrite = {
      backend: env.QUERY_REWRITE,
      ...(env.QUERY_REWRITE_PROVIDER
        ? { provider: env.QUERY_REWRITE_PROVIDER }
        : {}),
      ...(env.QUERY_REWRITE_MODEL ? { model: env.QUERY_REWRITE_MODEL } : {}),
      ...(env.QUERY_REWRITE_BASE_URL
        ? { baseUrl: env.QUERY_REWRITE_BASE_URL }
        : {}),
    };
  }

  if (env.SEARCH_TOPK) cfg.topK = Number(env.SEARCH_TOPK);

  // Valid env → the exact validated model; invalid env → the raw bag, so the
  // downstream failure modes stay exactly what they were before the migration.
  const { config, errors } = validateConfig(cfg);
  return errors.length ? cfg : config;
}

export default { defaultConfig, validateConfig, assertConfig, configFromEnv };

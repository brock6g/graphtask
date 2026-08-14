// SearchService — the single entry point both callers use (#173 §11 "two
// callers, one pipeline"): the route (POST /api/graphs/:gid/search, progressive
// UI) and the eval harness both go through here, so what ships is exactly what
// we measure. It does two jobs the pure pipeline deliberately doesn't:
//
//   1. ASSEMBLY — map a declarative config (config.ts) to concrete stage
//      instances (the registry below) and build a SearchPipeline. This is the
//      ports-&-adapters seam: dense/rerank/graphExpand slot into the registry
//      in later phases with no change to the pipeline executor.
//   2. CORPUS IO — load the graph's nodes from Postgres when the caller didn't
//      already supply a corpus (the eval supplies its own in-memory fixture).
//
// Providers (EmbeddingProvider/RerankProvider) are injected here in P2.1; for
// P2.0 only the lexical retriever exists and dense is skipped if requested.

import type { Pool } from 'pg';

import { SearchConfigError, validateConfig } from './config.ts';
import type { SearchConfig, SearchConfigInput } from './configModel.ts';
import { getJoiner } from './fusion.ts';
import { SearchPipeline } from './pipeline.ts';
import type { PipelineTimings } from './pipeline.ts';
import { createLexicalRetriever } from './retrievers/lexical.ts';
import {
  createDenseRetriever,
  createStoreDenseRetriever,
} from './retrievers/dense.ts';
import { createEmbeddingProvider } from './providers/embedding.ts';
import type { JsonFetch } from './providers/http.ts';
import { createRerankProvider } from './providers/rerank.ts';
import { createReranker } from './postprocessors/rerank.ts';
import { createQueryRewriter } from './queryRewrite.ts';
import type { QueryRewriter } from './queryRewrite.ts';
import { createGraphExpander } from './postprocessors/graphExpand.ts';
import { parseMarkdown } from '../markdown.ts';
import type {
  Candidate,
  Doc,
  EmbeddingProvider,
  Postprocessor,
  RerankProvider,
  Retriever,
  SearchContext,
} from './types.ts';
import type { PostprocessorName, RetrieverName } from './types.ts';

// Injected dependencies: a caller may pre-supply providers (tests inject
// fakes; routes pool the in-process ONNX models — one copy per process), the
// query rewriter, and the fetch/transformers seams for the provider factories.
export interface SearchDeps {
  pool?: Pool;
  embeddingProvider?: EmbeddingProvider | null;
  rerankProvider?: RerankProvider | null;
  queryRewriter?: QueryRewriter;
  fetchImpl?: JsonFetch;
  transformers?: unknown;
}

// Stage registry. Each entry is a factory (deps, config) => instance | null.
// Returning null means "not available / not configured" — the assembler drops
// it and the pipeline degrades to the remaining stages (lexical always answers).
// Literal registry keys + satisfies: an unchecked config string can never be
// indexed into the registry (validation narrows it first).
interface StageDeps extends SearchDeps {
  embeddingProvider: EmbeddingProvider | null;
  rerankProvider: RerankProvider | null;
}

type RetrieverFactory = (
  deps: StageDeps,
  config: SearchConfig,
) => Retriever | null;

const RETRIEVER_FACTORIES = {
  lexical: (deps: StageDeps, config: SearchConfig): Retriever | null =>
    createLexicalRetriever({ ranker: config?.lexical?.ranker }),
  // Dense needs an EmbeddingProvider; with backend `none` (or unconfigured) the
  // provider is null → dense drops → lexical-only. With a pool the store-backed
  // form runs (ANN over task_chunks, embedded at write time by the indexer) and
  // itself falls back to the in-memory leg (chunk ctx.corpus → embed → cosine)
  // where ANN can't apply — caller-supplied corpus, no pgvector, empty store.
  dense: (deps: StageDeps, config: SearchConfig): Retriever | null => {
    if (!deps.embeddingProvider) return null;
    // Query-side instruction prefix (#224) — applied to the query only, never
    // to indexed chunks, so toggling it requires no reindex.
    const queryPrefix = config?.providers?.embedding?.queryPrefix || '';
    return deps.pool
      ? createStoreDenseRetriever({
          pool: deps.pool,
          provider: deps.embeddingProvider,
          queryPrefix,
          // #226: ANN chunk-pool size, decoupled from the node top-K.
          ...(config?.dense?.chunkTopK
            ? { chunkTopK: config.dense.chunkTopK }
            : {}),
        })
      : createDenseRetriever({ provider: deps.embeddingProvider, queryPrefix });
  },
} satisfies Record<RetrieverName, RetrieverFactory>;

type PostprocessorFactory = (
  deps: StageDeps,
  config: SearchConfig,
) => Postprocessor | null;

const POSTPROCESSOR_FACTORIES = {
  // Phase 3 recall lever — k-hop BFS over `edges` (SQL/in-memory, no model).
  // Unlike rerank it has no provider to gate on: it runs whenever an edge
  // source exists (deps.pool+gid on the route, ctx.edges in eval/tests) and is
  // a graceful no-op otherwise, so the factory always returns the stage.
  graphExpand: (deps: StageDeps, config: SearchConfig): Postprocessor | null =>
    createGraphExpander({
      ...config.graphExpand,
      ...(deps.pool ? { pool: deps.pool } : {}),
    }),
  // Tier 2 cross-encoder. Needs a RerankProvider; with backend `none` (or
  // unconfigured) the provider is null → rerank drops and the fused order
  // stands (graceful). topM caps how many fused hits get scored (cost knob).
  rerank: (deps: StageDeps, config: SearchConfig): Postprocessor | null => {
    if (!deps.rerankProvider) return null;
    return createReranker({
      provider: deps.rerankProvider,
      ...(config.providers?.rerank?.topM !== undefined
        ? { topM: config.providers.rerank.topM }
        : {}),
      ...(config.providers?.rerank?.maxChars !== undefined
        ? { maxChars: config.providers.rerank.maxChars }
        : {}),
      ...(config.providers?.rerank?.input !== undefined
        ? { input: config.providers.rerank.input }
        : {}),
    });
  },
} satisfies Record<PostprocessorName, PostprocessorFactory>;

/**
 * Build a SearchPipeline from a validated config. Unknown-but-registered
 * stages that a phase hasn't implemented yet resolve to null and are dropped
 * (graceful), so a config naming `dense` today simply runs lexical-only.
 */
export function assemblePipeline(
  config: SearchConfig,
  deps: SearchDeps = {},
): SearchPipeline {
  // Adapters from config: build the embedding provider once and inject it so
  // the dense factory (and later the rerank postprocessor) just consume it.
  // A caller can pre-supply deps.embeddingProvider (tests inject a fake one).
  const stageDeps: StageDeps = {
    ...deps,
    embeddingProvider:
      deps.embeddingProvider ??
      createEmbeddingProvider(config.providers?.embedding || {}, deps),
    rerankProvider:
      deps.rerankProvider ??
      createRerankProvider(config.providers?.rerank || {}, deps),
  };

  const retrievers = config.retrievers
    .map((name) => RETRIEVER_FACTORIES[name](stageDeps, config))
    .filter((r): r is Retriever => r !== null);
  if (retrievers.length === 0) {
    // Never leave the pipeline legless: lexical is the always-on floor.
    retrievers.push(
      createLexicalRetriever({ ranker: config?.lexical?.ranker }),
    );
  }

  const postprocessors = config.postprocessors
    .map((name) => POSTPROCESSOR_FACTORIES[name](stageDeps, config))
    .filter((p): p is Postprocessor => p !== null);

  return new SearchPipeline({
    retrievers,
    joiner: getJoiner(config.fusion.mode),
    fusionOpts: { k: config.fusion.k },
    postprocessors,
    topK: config.topK,
  });
}

/** A corpus document as loaded from the store: a Doc plus the graph it came
 *  from, so multi-graph callers can attribute each hit back to its graph. */
export type CorpusDoc = Doc & { gid: string };

/**
 * Load a graph's nodes as the search corpus. Parses the markdown blob into the
 * {id,title,description,body,createdAt} shape the lexical ranker expects —
 * reusing src/markdown.ts so frontmatter parsing matches the rest of the app.
 * `created_at` arrives as a pg Date and is normalized to an ISO string: the
 * lexical ranker's tie-break parses it with `new Date(...)` either way, and
 * the Doc contract keeps the supported scalar types (string | number).
 */
export async function loadCorpus(
  pool: Pool,
  gid: string | readonly string[],
): Promise<CorpusDoc[]> {
  // One graph or a set of graphs (cross-graph search). Docs carry `gid` so
  // multi-graph callers can attribute each hit back to its graph.
  const gids = Array.isArray(gid) ? gid : [gid];
  const { rows } = await pool.query<{
    id: number;
    graph_id: string;
    content: string;
    created_at: Date | null;
  }>(
    'SELECT id, graph_id, content, created_at FROM tasks WHERE graph_id = ANY($1)',
    [gids],
  );
  return rows.map((row) => {
    const { meta, body } = parseMarkdown(row.content || '');
    return {
      id: row.id,
      gid: row.graph_id,
      title: meta.title != null ? String(meta.title) : '',
      description: meta.description != null ? String(meta.description) : '',
      body: body || '',
      ...(row.created_at != null
        ? { createdAt: row.created_at.toISOString() }
        : {}),
    };
  });
}

export interface SearchServiceOpts {
  config?: SearchConfigInput;
  pool?: Pool;
  deps?: SearchDeps;
}

export type SearchResult = {
  candidates: Candidate[];
  timings: PipelineTimings;
};

export class SearchService {
  config: SearchConfig;
  pool: Pool | undefined;
  providers: {
    embedding: EmbeddingProvider | null;
    rerank: RerankProvider | null;
  };
  queryRewriter: QueryRewriter | null;
  pipeline: SearchPipeline;

  constructor({ config, pool, deps = {} }: SearchServiceOpts = {}) {
    const { config: validated, errors } = validateConfig(config);
    if (errors.length) {
      throw new SearchConfigError(
        `invalid search config: ${errors.join('; ')}`,
        errors,
      );
    }
    this.config = validated;
    this.pool = pool;
    // Providers are created here (not buried in assemblePipeline) and exposed
    // so the route can POOL them into ad-hoc per-request services — a local-onnx
    // provider holds an ONNX model in process memory, and a second copy OOMs
    // the box (#436 incident). Callers may still pre-supply either via deps.
    this.providers = {
      embedding:
        deps.embeddingProvider ??
        createEmbeddingProvider(validated.providers?.embedding || {}, deps),
      rerank:
        deps.rerankProvider ??
        createRerankProvider(validated.providers?.rerank || {}, deps),
    };
    // Optional pre-retrieval query rewriter (#436/E11). null unless configured.
    // Tests/eval inject deps.queryRewriter; production builds it from config.
    this.queryRewriter =
      deps.queryRewriter ??
      createQueryRewriter(validated.queryRewrite || {}, deps);
    this.pipeline = assemblePipeline(validated, {
      ...(pool ? { pool } : {}),
      ...deps,
      embeddingProvider: this.providers.embedding,
      rerankProvider: this.providers.rerank,
    });
  }

  /**
   * Run a search. Corpus resolution order: explicit ctx.corpus (eval / tests)
   * → load from PG by gid (route). Returns the pipeline's
   * { candidates, timings } unchanged so both callers see per-stage latency.
   */
  async search(query: string, ctx: SearchContext = {}): Promise<SearchResult> {
    // Pre-retrieval rewrite (#436/E11): the rewritten query drives the lexical +
    // dense legs; the ORIGINAL is kept on ctx.rawQuery so any caller that wants
    // to highlight against what the user typed still can. Rewriting never throws
    // (it falls back to the raw query), so this is safe to always await.
    const rawQuery = query;
    if (this.queryRewriter && typeof query === 'string' && query.trim()) {
      query = await this.queryRewriter.rewrite(query);
    }
    ctx = { ...ctx, rawQuery: ctx.rawQuery ?? rawQuery };
    let corpus: Doc[] | undefined = ctx.corpus;
    // corpusFromStore tells the dense retriever whether ANN over task_chunks
    // ranks the SAME documents the caller is searching. A caller-supplied
    // corpus (eval fixture, tests) must be ranked in-memory, never against
    // live store rows.
    let corpusFromStore = false;
    if (!corpus) {
      const scope = ctx.gids && ctx.gids.length ? ctx.gids : ctx.gid;
      if (!this.pool || !scope) {
        throw new Error(
          'SearchService.search needs either ctx.corpus or (pool + ctx.gid/gids)',
        );
      }
      corpus = await loadCorpus(this.pool, scope);
      corpusFromStore = true;
    }
    return this.pipeline.run(query, { ...ctx, corpus, corpusFromStore });
  }
}

export default { SearchService, assemblePipeline, loadCorpus };

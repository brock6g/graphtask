// Exact declaration for public/search-lexical.js — the one cross-runtime
// module: the browser executes the JavaScript, Node imports it from the
// search retriever and tests/eval. This file only describes it to the
// TypeScript server program; it is never loaded by the browser.

export type FieldName = 'title' | 'description' | 'body';
export type MatchRange = [start: number, end: number];

export interface LexDoc {
  id: number | string;
  title?: string;
  description?: string;
  body?: string;
  createdAt?: string | number;
}

export interface FieldMatchResult {
  matched: boolean;
  freq: number;
  firstIndex: number;
}

export interface Snippet {
  text: string;
  ranges: MatchRange[];
}

export interface LexicalOptions {
  limit?: number;
  snippetMax?: number;
}

export interface LexicalHit<D extends LexDoc = LexDoc> {
  id: D['id'];
  doc: D;
  field: FieldName;
  tier: number;
  freq: number;
  snippet: Snippet;
}

export interface Bm25Hit<D extends LexDoc = LexDoc> extends LexicalHit<D> {
  score: number;
}

export const FIELD_ORDER: readonly ['title', 'description', 'body'];
export function tokenize(query: string): string[];
export function fieldMatch(
  text: string | null | undefined,
  terms: readonly string[],
): FieldMatchResult;
export function matchRanges(
  text: string | null | undefined,
  terms: readonly string[],
): MatchRange[];
export function buildSnippet(
  text: string | null | undefined,
  terms: readonly string[],
  max?: number,
): Snippet;
export function lexicalSearch<D extends LexDoc>(
  query: string,
  docs: D[],
  opts?: LexicalOptions,
): LexicalHit<D>[];
export function wordTokens(text: string | null | undefined): string[];
export function bm25Search<D extends LexDoc>(
  query: string,
  docs: D[],
  opts?: LexicalOptions,
): Bm25Hit<D>[];
declare const lexical: {
  lexicalSearch: typeof lexicalSearch;
  bm25Search: typeof bm25Search;
  fieldMatch: typeof fieldMatch;
  matchRanges: typeof matchRanges;
  buildSnippet: typeof buildSnippet;
  tokenize: typeof tokenize;
  wordTokens: typeof wordTokens;
  FIELD_ORDER: typeof FIELD_ORDER;
};
export default lexical;

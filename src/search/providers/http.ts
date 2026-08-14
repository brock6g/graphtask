// Shared HTTP plumbing for the model-backend providers (graph task #194, P2.1).
// One contract covers local TEI and Modal — they differ only by URL + model +
// auth header (#173 §10), so the transport lives here once and embedding.ts /
// rerank.ts just shape the request/response.

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_RETRIES = 2;

export interface AuthConfig {
  token?: string;
  modalKey?: string;
  modalSecret?: string;
}

export interface PostOpts {
  timeoutMs?: number;
  retries?: number;
}

// Declared here (its owning module): carries the HTTP status so callers can
// distinguish 4xx (our bug — fail fast) from 5xx (provider warming — retried).
class ProviderHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Auth header is chosen by which credential is configured — NOT by a separate
 * "is this Modal?" flag — so swapping local⇄Modal stays a pure env change
 * (#173 §10: "swap = env change, no code change"). Modal proxy-auth wins when
 * both key+secret are present; otherwise a bearer token; otherwise no auth.
 */
export function authHeaders(cfg: AuthConfig = {}): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.modalKey && cfg.modalSecret) {
    h['Modal-Key'] = cfg.modalKey;
    h['Modal-Secret'] = cfg.modalSecret;
  } else if (cfg.token) {
    h['Authorization'] = `Bearer ${cfg.token}`;
  }
  return h;
}

/** The one fetch contract the providers use: POST JSON and read the JSON body. */
export type JsonFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * POST JSON with a timeout and bounded retry. Retries network errors, timeouts,
 * and 5xx (the provider is warming / scaled-to-zero); fails fast on 4xx (a 4xx
 * is our bug — bad auth or payload — and retrying won't fix it).
 */
export async function postJson(
  fetchFn: JsonFetch,
  url: string,
  payload: unknown,
  headers: Record<string, string>,
  { timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES }: PostOpts = {},
): Promise<unknown> {
  const body = JSON.stringify(payload);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    // Network errors / timeouts are retryable — keep them inside the catch.
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt >= retries) throw err;
      continue;
    }
    clearTimeout(timer);
    if (res.ok) return await res.json();
    // HTTP-status failures are handled here, OUTSIDE the network catch, so a
    // 4xx fails fast (our bug — bad auth/payload) instead of being retried.
    const httpErr = new ProviderHttpError(
      `provider responded HTTP ${res.status}`,
      res.status,
    );
    if (res.status >= 500 && attempt < retries) {
      lastErr = httpErr;
      continue;
    }
    throw httpErr;
  }
  throw lastErr;
}

/** L2-normalize so cosine == dot product downstream (the EmbeddingProvider
 *  contract promises normalized vectors regardless of server-side settings). */
export function l2normalize(vec: number[]): number[] {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return vec.map((x) => x / norm);
}

export default {
  authHeaders,
  postJson,
  l2normalize,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRIES,
};

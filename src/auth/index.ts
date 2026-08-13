// Auth provider selector. AUTH_PROVIDER picks the adapter at process start;
// the rest of the app calls getAdapter() and never imports concrete adapter
// files. Clerk is loaded via dynamic import so that AUTH_PROVIDER=none never
// pays the cost of @clerk/express being on disk or in the module graph.
import * as none from './none.ts';
import type { AuthAdapter } from './types.ts';

let cached: AuthAdapter | undefined;

export async function getAdapter(): Promise<AuthAdapter> {
  if (cached) return cached;
  const provider = process.env.AUTH_PROVIDER || 'none';
  if (provider === 'none') {
    cached = none.adapter;
  } else if (provider === 'clerk') {
    const clerk = await import('./clerk.ts');
    cached = clerk.adapter;
  } else {
    throw new Error(`unknown AUTH_PROVIDER: ${provider}`);
  }
  return cached;
}

// Whether this deployment has accounts enabled — i.e. any provider other than
// `none`. Reads the currently-installed adapter (set at boot by getAdapter, or
// swapped in by tests), so it stays correct under test adapter swaps. Returns
// false before any adapter is cached. Synchronous on purpose: hot-path callers
// (e.g. the POST /api/graphs orphan guard) shouldn't await.
export function authEnabled(): boolean {
  return !!cached && cached.provider !== 'none';
}

// Test-only: drop the cached adapter so a different AUTH_PROVIDER env can be
// picked up. Production never calls this.
export function _resetAdapterCacheForTests(): void {
  cached = undefined;
}

// Test-only: install a fully-formed adapter object directly. Used by route
// tests to simulate a signed-in user via a request header, bypassing Clerk
// entirely. The adapter object must implement `provider`, `middlewares()`,
// `verify(req)`, and `publishableKey()`.
export function _setAdapterForTests(adapter: AuthAdapter): void {
  cached = adapter;
}

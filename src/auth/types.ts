// Canonical auth adapter contract. Only src/auth/none.ts and src/auth/clerk.ts
// implement this interface; access, middleware, guards, tokens, and pending
// members are consumers. Tests inject a structurally compatible adapter
// through _setAdapterForTests in src/auth/index.ts.

import type { Request, RequestHandler } from 'express';

export interface AuthIdentity {
  providerUserId: string;
  email: string | null;
  displayName: string | null;
}

export interface AuthAdapter {
  provider: string;
  middlewares(): RequestHandler[];
  verify(req: Request): Promise<AuthIdentity | null>;
  publishableKey(): string | null | undefined;
}

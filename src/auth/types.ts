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

// "No auth" adapter. Default for local and self-hosted deployments. Every
// request is anonymous; nothing is mounted; nothing is verified.
import type { AuthAdapter } from './types.ts';

export const adapter: AuthAdapter = {
  provider: 'none',
  middlewares() {
    return [];
  },
  async verify(_req) {
    return null;
  },
  publishableKey() {
    return undefined;
  },
};

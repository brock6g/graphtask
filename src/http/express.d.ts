// Express request lifecycle augmentation. These properties are initialized for
// every request by the middleware chain in src/app.js:
//   - writerType middleware always sets `writerType` and `writer`;
//   - verifyAuth always sets `user` and `viaAgentToken`;
//   - requireGraph is the ONLY owner of `graph` and `graphMember`, so they stay
//     guard-scoped (optional here); guarded handlers narrow once through
//     src/http/graphContext.ts instead of asserting global presence.

import type { UserRow, GraphRow, GraphMemberRow } from '../db/rows.ts';
import type { RequestWriter, WriterType } from '../writerType.ts';

declare global {
  namespace Express {
    interface Request {
      user: UserRow | null;
      viaAgentToken: boolean;
      writerType: WriterType;
      writer: RequestWriter;
      graph?: GraphRow;
      graphMember?: GraphMemberRow | null;
    }
  }
}

export {};

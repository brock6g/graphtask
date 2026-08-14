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

import type { RejectionCode } from '../modules/sync/appliers/applier';
import type { StreakSummary } from '../modules/sync/streak';

// A change that was refused. The rest of the push still applies.
export interface SyncRejection {
  // Position of the change in `changes`.
  index: number;
  // The change's `type`, when it had one.
  type: string | null;
  // The row it was for (`"2026-12-13:prayer"`, `"JHN.3.16"`, an id), when it could be read.
  id: string | null;
  // A code from messages.config.ts: DATE_TOO_OLD, GRACE_DAY_LIMIT, VALIDATION_FAILED, …
  reason: RejectionCode;
  // A friendly message for the code.
  message: string;
}

// POST /v1/sync/push → `{ data: PushResult }`.
export interface PushResult {
  // Changes accepted (including ones that were already there).
  applied: number;
  rejected: SyncRejection[];
  // The highest `rev` among this user's synced rows after the push (a string: it is a BIGINT).
  rev: string;
  // The server's streak for the user's today, after the push.
  streak: StreakSummary;
}

// One row in a pull: the same `{ type, op, data }` a push sends, plus its `rev`.
export interface PullChange {
  type: string;
  op: 'upsert' | 'delete';
  rev: string;
  data: Record<string, unknown>;
}

// GET /v1/sync/pull → `{ data: PullResult }`.
export interface PullResult {
  changes: PullChange[];
  // next since; last page may jump to the highest purged rev
  rev: string;
  // More rows wait: pull again with `since = rev` straight away.
  hasMore: boolean;
  // since is below a purged delete: phone pulls everything from 0
  resync?: true;
}

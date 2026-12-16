import type { Prisma } from '../../generated/prisma/client';
import { ReportStatus, ReportTarget } from '../../generated/prisma/enums';
import type {
  ReportReason,
  ReportStatusName,
  ReportTargetType,
} from '../../types/report.types';

/**
 * Reports and moderation (block 5.5, docs/backend.md section 19): the shared rules.
 *
 * PRIVACY: a report's note and the reported words are never logged. The note is encrypted
 * with the reporter's data key (`report.note`); the words stay encrypted with their author's
 * key and are decrypted only for a moderator's detail view (audited).
 */

/** Distinct open reporters that hide a testimony or request (and flag a circle or person). */
export const AUTO_HIDE_REPORTERS = 3;

/** Reports per user per hour (`POST /v1/reports`; repeats count too). */
export const REPORT_RATE_LIMIT = {
  default: { limit: 20, ttl: 60 * 60_000 },
} as const;

/** The longest note a reporter can add. */
export const REPORT_NOTE_MAX = 500;

/** Context (AAD) of a report's note, encrypted with the reporter's data key. Never rename. */
export const REPORT_NOTE_CONTEXT = 'report.note';

export const REPORT_REASONS = [
  'spam',
  'abuse',
  'inappropriate',
  'other',
] as const satisfies readonly ReportReason[];

export const TARGET_FROM_API: Record<ReportTargetType, ReportTarget> = {
  testimony: ReportTarget.TESTIMONY,
  request: ReportTarget.CIRCLE_REQUEST,
  circle: ReportTarget.CIRCLE,
  user: ReportTarget.USER,
};

export const TARGET_TO_API: Record<ReportTarget, ReportTargetType> = {
  TESTIMONY: 'testimony',
  CIRCLE_REQUEST: 'request',
  CIRCLE: 'circle',
  USER: 'user',
};

export const STATUS_FROM_API: Record<ReportStatusName, ReportStatus> = {
  open: ReportStatus.OPEN,
  actioned: ReportStatus.ACTIONED,
  dismissed: ReportStatus.DISMISSED,
};

export const STATUS_TO_API: Record<ReportStatus, ReportStatusName> = {
  OPEN: 'open',
  ACTIONED: 'actioned',
  DISMISSED: 'dismissed',
};

/** Testimonies and requests: what three reports hide (circles and people are only flagged). */
export const isContentTarget = (type: ReportTarget): boolean =>
  type === ReportTarget.TESTIMONY || type === ReportTarget.CIRCLE_REQUEST;

/** A stored reason, read back safely (rows are only written through the schema). */
export const reasonOf = (raw: string): ReportReason =>
  (REPORT_REASONS as readonly string[]).includes(raw)
    ? (raw as ReportReason)
    : 'other';

/**
 * Serializes everything about one reported item until the transaction ends: new reports
 * (one open report per reporter, the three-reporter count) and staff actions (resolving
 * every open report). A transaction-scoped advisory lock instead of a unique index:
 * "one **open** report per reporter and item" would need a partial unique index (a schema
 * change); the lock plus a check inside it gives the same guarantee, and reports are rare
 * enough that queueing per item costs nothing.
 *
 * Lock order: this lock first, then the circle's row lock (a report re-reads membership
 * `FOR SHARE`; an action removing a member or closing a circle takes it `FOR UPDATE`), then
 * `notify`'s sync locks. Nothing takes this lock while holding a circle lock.
 */
export async function lockReportTarget(
  tx: Prisma.TransactionClient,
  type: ReportTarget,
  targetId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`report:${type}:${targetId}`}, 0))`;
}

/** Distinct people with an open report on the item. */
export async function openReporters(
  tx: Prisma.TransactionClient,
  type: ReportTarget,
  targetId: string,
): Promise<number> {
  const rows = await tx.report.groupBy({
    by: ['reporterId'],
    where: { targetType: type, targetId, status: ReportStatus.OPEN },
  });
  return rows.length;
}

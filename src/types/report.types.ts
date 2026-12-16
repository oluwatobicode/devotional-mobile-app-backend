/**
 * Reports and moderation (block 5.5). The app reports with `POST /v1/reports`; staff
 * handle reports under `/v1/admin/reports`.
 */

/** What can be reported, as the app names it. */
export type ReportTargetType = 'testimony' | 'request' | 'circle' | 'user';

/** Why. `other` when the app sends none. */
export type ReportReason = 'spam' | 'abuse' | 'inappropriate' | 'other';

export type ReportStatusName = 'open' | 'actioned' | 'dismissed';

/** `POST /v1/reports`: the reporter's own report. The note is never sent back. */
export interface ReportReceipt {
  id: string;
  targetType: ReportTargetType;
  targetId: string;
  reason: ReportReason;
  status: ReportStatusName;
  createdAt: string;
}

// ─── Staff panel ──

/** What a moderator can do from a report (`POST /v1/admin/reports/:id/action`). */
export type ModerationAction =
  'hide' | 'unhide' | 'remove_member' | 'close_circle' | 'suspend_user';

export interface PersonRef {
  id: string;
  name: string;
  email: string;
}

/**
 * One reported item in the staff list (`GET /v1/admin/reports`): the reports with the
 * asked status, grouped by what they are about. Never any text anyone wrote.
 */
export interface ReportGroup {
  /** The newest report in the group: open it with `GET /v1/admin/reports/:reportId`. */
  reportId: string;
  targetType: ReportTargetType;
  targetId: string;
  status: ReportStatusName;
  /** Reports in this group (this status). */
  reports: number;
  /** Distinct people who reported it (this status). */
  reporters: number;
  reasons: Record<ReportReason, number>;
  firstReportedAt: string;
  lastReportedAt: string;
  /** 3 or more distinct reporters: hidden automatically (testimonies, requests) or flagged (circles, people). */
  flagged: boolean;
  target: ReportTargetSummary;
}

export interface ReportTargetSummary {
  /** `false` once the item, circle or account is gone (deleted). */
  exists: boolean;
  /** Testimonies and requests: hidden from the circle right now. */
  hidden?: boolean;
  /** The circle the item is in, or the reported circle. */
  circle?: { id: string; name: string; closed: boolean } | null;
  /** Who wrote the item, or the reported person. */
  user?: { id: string; name: string; suspended: boolean } | null;
}

/** `GET /v1/admin/reports/:id`: everything a moderator needs, audited as `report.view`. */
export interface ReportDetail {
  report: StaffReport;
  target: {
    type: ReportTargetType;
    id: string;
    exists: boolean;
    /** Testimonies and requests: when it was hidden, or null. */
    hiddenAt?: string | null;
    circle: {
      id: string;
      name: string;
      closedAt: string | null;
      members: number;
      owner: { id: string; name: string } | null;
    } | null;
    /** The author of a testimony or request, or the reported person. */
    user: (PersonRef & { suspendedAt: string | null }) | null;
    /**
     * The reported words, decrypted for this view only: a testimony's `answered` and
     * `text`, a request's `text`. `null` for circles and people, deleted items, or text
     * that can't be decrypted (`contentUnreadable: true`).
     */
    content: { answered?: string; text: string; createdAt: string } | null;
    contentUnreadable?: boolean;
  };
  /** Every report on the same item, newest first (at most 100). */
  reports: StaffReport[];
  /** Distinct people with an open report on it. */
  openReporters: number;
}

export interface StaffReport {
  id: string;
  status: ReportStatusName;
  reason: ReportReason;
  /** The reporter's note, decrypted for staff; null if none or unreadable. */
  note: string | null;
  createdAt: string;
  reporter: PersonRef;
  handledAt: string | null;
  handledBy: { id: string; name: string } | null;
  /** What was done (`hide`, `remove_member`…, `dismiss`). */
  action: string | null;
}

/** `POST /v1/admin/reports/:id/action` and `/dismiss`. */
export interface ModerationResult {
  action: ModerationAction | 'dismiss';
  targetType: ReportTargetType;
  targetId: string;
  /** Open reports on the item that this resolved. */
  resolved: number;
  /** Testimonies and requests: hidden after this. */
  hidden?: boolean;
  /** What a circle or person action touched. */
  circleId?: string;
  userId?: string;
}

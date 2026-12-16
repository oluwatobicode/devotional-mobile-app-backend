import type {
  CampaignStatus,
  EngagementSegment,
  Platform,
} from '../generated/prisma/enums';

/** The staff panel's shapes for block 5.6 (overview and campaigns), `/v1/admin/*`. */

/** `GET /v1/admin/overview` → `{ data: AdminOverview }`. Staff accounts are never counted. */
export interface AdminOverview {
  /** When these numbers were worked out (ISO). Cached for 10 minutes. */
  computedAt: string;
  /** True when served from the 10-minute cache. */
  cached: boolean;
  /** Days are counted on this calendar (Lagos, WAT). */
  timezone: string;
  /** Today on that calendar (`YYYY-MM-DD`). */
  today: string;
  users: {
    /** Every non-staff account, suspended ones included. */
    total: number;
    suspended: number;
    /** Sign-ups on the last 1, 7 and 30 Lagos days (today included). */
    new: { today: number; days7: number; days30: number };
  };
  /** People with any ticked track (`DayTrack`) on the last 1, 7 and 30 days (DAU, WAU, MAU). */
  active: { today: number; days7: number; days30: number };
  /** Block 5.1's segments (people with no engagement row yet count as NEW). */
  segments: {
    counts: Record<EngagementSegment, number>;
    total: number;
    /** When the engagement job last wrote a row (ISO), or null. */
    computedAt: string | null;
  };
  /** People whose streak (as of the last engagement run) is at least one day. */
  streaks: { going: number };
  circles: {
    /** Circles not closed or deleted. */
    total: number;
    /** Of those, circles where a current member ticked a track in the last 7 days. */
    active: number;
  };
  /** Finished prayer sessions on the last 7 and 30 days. */
  prayer: {
    days7: { sessions: number; minutes: number };
    days30: { sessions: number; minutes: number };
  };
  /** Open reports (5.5): reports and the distinct items they are about. */
  reports: { open: number; openItems: number };
  /** The last 30 days, oldest first: sign-ups and active people per day. */
  series: { day: string; signups: number; active: number }[];
}

/** Who a campaign goes to. Empty `segments` = everyone; empty `platforms` = any phone. */
export interface CampaignAudience {
  segments: EngagementSegment[];
  /** Only people with a registered push token on one of these platforms. */
  platforms: Platform[];
  /** Include staff accounts (for testing). Default false. */
  includeStaff: boolean;
  /**
   * Staff accounts only (a safe test send; segments and platforms still narrow it). Content
   * editors may schedule and send these themselves. Default false.
   */
  staffOnly: boolean;
}

/** `PUSH`, `INBOX` or `PUSH_AND_INBOX` (the `MessageChannel` values staff campaigns use). */
export type CampaignChannel = 'PUSH' | 'INBOX' | 'PUSH_AND_INBOX';

/** `POST /campaigns/audience` and `GET /campaigns/:id/audience`. */
export interface CampaignAudiencePreview {
  audience: CampaignAudience;
  /** Everyone the audience matches now. */
  total: number;
  /** Of those: suspended (skipped when sent). */
  suspended: number;
  /** Of those: turned "News from Lamba" off (skipped when sent). */
  optedOut: number;
  /** Of those: with at least one push token. */
  withDevice: number;
  /**
   * Would get something if it were sent now, for `channel`: not suspended, not opted out, and
   * for `PUSH` a device. (For `PUSH_AND_INBOX` people without a device get the inbox item.)
   */
  reachable: number;
  channel: CampaignChannel | null;
  /** When the engagement segments were last computed (ISO), or null. */
  segmentsComputedAt: string | null;
}

export interface AdminCampaign {
  id: string;
  title: string;
  body: string;
  channel: CampaignChannel;
  /** In-app path opened on tap; null = Today (`/`). */
  deepLink: string | null;
  audience: CampaignAudience;
  status: CampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  /** When every recipient was handled. */
  sentAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: { id: string; name: string } | null;
  cancelledBy: { id: string; name: string } | null;
}

/** Delivery numbers from `CampaignRecipient` (and the pushes it queued). */
export interface CampaignStats {
  /** Recipient rows written so far (final once `expanded`). */
  recipients: number;
  /** Every recipient row is written. */
  expanded: boolean;
  /** Recipient status counts: PENDING (not handled yet), SENT (inbox item / push queued), SKIPPED, FAILED. */
  pending: number;
  sent: number;
  skipped: number;
  failed: number;
  /** SKIPPED by reason: OPTED_OUT, SUSPENDED, DELETED, NO_DEVICE, STAFF, CANCELLED. */
  skippedBy: Record<string, number>;
  /** The queued pushes, from the push outbox (rows are cleaned 30 days after they settle: `expired`). */
  push: {
    queued: number;
    waiting: number;
    delivered: number;
    skipped: number;
    failed: number;
    expired: number;
  };
  /** Inbox items made, and how many the person has read. */
  inbox: { made: number; read: number };
}

export interface AdminCampaignDetail extends AdminCampaign {
  stats: CampaignStats;
}

export interface AdminCampaignPage {
  items: AdminCampaign[];
  nextCursor: string | null;
}

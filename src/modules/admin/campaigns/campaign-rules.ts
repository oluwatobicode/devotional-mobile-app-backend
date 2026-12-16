import { Prisma } from '../../../generated/prisma/client';
import {
  EngagementSegment,
  MessageChannel,
  Platform,
  StaffRole,
} from '../../../generated/prisma/enums';
import type {
  CampaignAudience,
  CampaignChannel,
} from '../../../types/admin-campaigns.types';

/**
 * Rules for staff campaigns (block 5.6, docs/backend.md §19 "Messages"): the deep-link
 * allow-list, the audience and how it becomes SQL, and the channels. Shared by the admin
 * routes (preview) and the sender (expansion), so both count the same people.
 */

/** Where a tap opens when the campaign has no deep link: Today. */
export const DEFAULT_CAMPAIGN_HREF = '/';

/**
 * App screens a campaign may open (`lamb-app/src/app`, expo-router paths). Only screens that
 * make sense from a tap, with no state they need first (no sign-in, modal or confirm screens).
 */
export const CAMPAIGN_LINK_PATHS: readonly string[] = [
  '/',
  '/notifications',
  '/you',
  '/circles',
  '/circles/challenges',
  '/circles/new',
  '/circles/join',
  '/library',
  '/library/bible',
  '/library/prayers',
  '/library/sermons',
  '/bible/plans',
  '/new-prayer',
  '/prayer/journal',
  '/settings',
  '/settings/notifications',
  '/settings/reminder',
  '/settings/tracks',
  '/settings/badges',
  '/settings/recap',
  '/settings/year',
];

const ID = '[A-Za-z0-9_-]{1,80}';
/** Screens with an id: a reading plan, a sermon, a series, a Bible chapter (`/bible/JHN/3`). */
export const CAMPAIGN_LINK_PATTERNS: readonly RegExp[] = [
  new RegExp(`^/bible/plans/${ID}$`),
  new RegExp(`^/sermons/${ID}$`),
  new RegExp(`^/sermons/series/${ID}$`),
  /^\/bible\/[1-4A-Z]{3}\/[1-9]\d{0,2}$/,
];

/** Whether `path` is an app screen a campaign may open. Exact paths only: no query or hash. */
export function isAllowedCampaignLink(path: string): boolean {
  return (
    CAMPAIGN_LINK_PATHS.includes(path) ||
    CAMPAIGN_LINK_PATTERNS.some((p) => p.test(path))
  );
}

/** The `MessageChannel` values a staff campaign may use (`EMAIL` is for churches, later). */
export const CAMPAIGN_CHANNELS = [
  MessageChannel.PUSH,
  MessageChannel.INBOX,
  MessageChannel.PUSH_AND_INBOX,
] as const satisfies readonly CampaignChannel[];

/** `notify`'s `only` for a channel (`undefined` = both). */
export function notifyOnly(
  channel: CampaignChannel,
): 'push' | 'inbox' | undefined {
  if (channel === MessageChannel.PUSH) return 'push';
  if (channel === MessageChannel.INBOX) return 'inbox';
  return undefined;
}

export const EMPTY_AUDIENCE: CampaignAudience = {
  segments: [],
  platforms: [],
  includeStaff: false,
  staffOnly: false,
};

const SEGMENTS = new Set<string>(Object.values(EngagementSegment));
const PLATFORMS = new Set<string>(Object.values(Platform));

/** The stored `Campaign.audience` JSON, read defensively (unknown values dropped). */
export function audienceFromJson(value: unknown): CampaignAudience {
  const v = (value ?? {}) as Record<string, unknown>;
  const list = (x: unknown, allowed: Set<string>) =>
    Array.isArray(x)
      ? [...new Set(x.filter((s): s is string => allowed.has(s as string)))]
      : [];
  return {
    segments: list(v.segments, SEGMENTS) as EngagementSegment[],
    platforms: list(v.platforms, PLATFORMS) as Platform[],
    includeStaff: v.includeStaff === true,
    staffOnly: v.staffOnly === true,
  };
}

/**
 * The WHERE conditions (on `"User" u` left-joined to `"UserEngagement" e`) for an audience.
 * People with no engagement row yet count as `NEW`, as in `EngagementService.segmentCounts`.
 * Suspended people match (the sender skips them, so the stats show them); deleted people are
 * gone. Staff only with `includeStaff`; with `staffOnly`, nobody but staff (a test send).
 */
export function audienceWhere(audience: CampaignAudience): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (audience.staffOnly) parts.push(Prisma.sql`u."staffRole" IS NOT NULL`);
  else if (!audience.includeStaff) {
    parts.push(Prisma.sql`u."staffRole" IS NULL`);
  }
  if (audience.segments.length) {
    parts.push(
      Prisma.sql`COALESCE(e.segment::text, 'NEW') = ANY(${audience.segments}::text[])`,
    );
  }
  if (audience.platforms.length) {
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "PushToken" t
      WHERE t."userId" = u.id AND t.platform::text = ANY(${audience.platforms}::text[]))`);
  }
  return parts.length ? Prisma.join(parts, ' AND ') : Prisma.sql`TRUE`;
}

/** Why a recipient was skipped (`CampaignRecipient.error`). */
export const RECIPIENT_SKIP = {
  /** The account was deleted after the recipient row was written. */
  DELETED: 'DELETED',
  SUSPENDED: 'SUSPENDED',
  /** "News from Lamba" (`Preferences.notifyAnnouncements`) is off. */
  OPTED_OUT: 'OPTED_OUT',
  /** A push-only campaign and no registered device. */
  NO_DEVICE: 'NO_DEVICE',
  /** Became staff after the rows were written, and the campaign doesn't include staff. */
  STAFF: 'STAFF',
  /** A staff-only campaign, and they stopped being staff after the rows were written. */
  NOT_STAFF: 'NOT_STAFF',
  /** The campaign was cancelled before this person's turn. */
  CANCELLED: 'CANCELLED',
} as const;
export type RecipientSkip =
  (typeof RECIPIENT_SKIP)[keyof typeof RECIPIENT_SKIP];

/** Facts about a recipient when their turn comes. */
export interface RecipientFacts {
  exists: boolean;
  suspended: boolean;
  staff: boolean;
  announcements: boolean;
  hasDevice: boolean;
}

/**
 * What to do for one recipient: skip (with why), or deliver through `notify` with `only`
 * (`PUSH_AND_INBOX` without a device gets the inbox item alone).
 */
export function recipientPlan(
  channel: CampaignChannel,
  audience: CampaignAudience,
  facts: RecipientFacts,
): { skip: RecipientSkip } | { only: 'push' | 'inbox' | undefined } {
  if (!facts.exists) return { skip: RECIPIENT_SKIP.DELETED };
  if (facts.suspended) return { skip: RECIPIENT_SKIP.SUSPENDED };
  if (audience.staffOnly) {
    if (!facts.staff) return { skip: RECIPIENT_SKIP.NOT_STAFF };
  } else if (facts.staff && !audience.includeStaff) {
    return { skip: RECIPIENT_SKIP.STAFF };
  }
  if (!facts.announcements) return { skip: RECIPIENT_SKIP.OPTED_OUT };
  const only = notifyOnly(channel);
  if (!facts.hasDevice) {
    if (only === 'push') return { skip: RECIPIENT_SKIP.NO_DEVICE };
    return { only: 'inbox' };
  }
  return { only };
}

/**
 * Who may release a campaign to phones (schedule, send now, or edit one already scheduled):
 * super admins, for any audience; content editors only for a **staff-only** audience (a test
 * send reaches nobody but the team). The routes let content editors in; this decides.
 */
export function mayReleaseCampaign(
  role: StaffRole,
  audience: CampaignAudience,
): boolean {
  return (
    role === StaffRole.SUPER_ADMIN ||
    (role === StaffRole.CONTENT_EDITOR && audience.staffOnly)
  );
}

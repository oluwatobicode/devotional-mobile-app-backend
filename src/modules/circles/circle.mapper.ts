import {
  CircleBadge,
  CircleRole,
  CircleType,
  ChallengeKind,
  type Prisma,
} from '../../generated/prisma/client';
import { addDays, localDateFromDb, localToday } from '../../common/utils/dates';
import {
  AVATAR_COLORS,
  CIRCLE_BADGE,
  CIRCLE_ROLE,
  CIRCLE_TYPE,
  type Circle,
  type CircleBadgeId,
  type CircleChallenge,
  type CircleMemberView,
  type CircleNotify,
  type CircleRoleId,
  type CircleTypeId,
  type PartnerInfo,
} from '../../types/circle.types';
import type { Board, BoardExpectation } from './board/board.service';

/** Family and group circles. */
export const MAX_MEMBERS = 12;
/** Prayer partner circles: just two people. */
export const MAX_PARTNER_MEMBERS = 2;

export function maxMembersFor(type: CircleType): number {
  return type === CircleType.PARTNER ? MAX_PARTNER_MEMBERS : MAX_MEMBERS;
}

/** The rule's `{minutes}` when a challenge has none (the app's `ruleText`). */
const DEFAULT_RULE_MINUTES = 30;

export const CIRCLE_CHALLENGE_SELECT = {
  id: true,
  title: true,
  kind: true,
  days: true,
  rule: true,
  minutes: true,
} as const satisfies Prisma.ChallengeSelect;

/**
 * Everything a circle response reads. Members are the ones still in the
 * circle, oldest first, with their name and nothing else from `User`: never
 * an email or anything private.
 */
export const CIRCLE_SELECT = {
  id: true,
  name: true,
  type: true,
  maxMembers: true,
  standInGapPerWeek: true,
  challengeStartOn: true,
  challengeMinutes: true,
  createdAt: true,
  challenge: { select: CIRCLE_CHALLENGE_SELECT },
  /** The live code (at most one: a partial unique index). Expired ones are hidden by toCircle. */
  invites: {
    where: { revokedAt: null },
    select: { code: true, expiresAt: true },
    take: 1,
  },
  members: {
    where: { leftAt: null },
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
    select: {
      userId: true,
      role: true,
      badge: true,
      notifyFinishes: true,
      notifyNudges: true,
      notifyEvening: true,
      user: { select: { name: true } },
    },
  },
} as const satisfies Prisma.CircleSelect;

export type CircleRow = Prisma.CircleGetPayload<{
  select: typeof CIRCLE_SELECT;
}>;
type ChallengeRow = NonNullable<CircleRow['challenge']>;
type MemberRow = CircleRow['members'][number];

export const TYPE_FROM_DB: Record<CircleType, CircleTypeId> = {
  [CircleType.FAMILY]: CIRCLE_TYPE.FAMILY,
  [CircleType.GROUP]: CIRCLE_TYPE.GROUP,
  [CircleType.PARTNER]: CIRCLE_TYPE.PARTNER,
};
export const ROLE_FROM_DB: Record<CircleRole, CircleRoleId> = {
  [CircleRole.DOER]: CIRCLE_ROLE.DOER,
  [CircleRole.SUPPORTER]: CIRCLE_ROLE.SUPPORTER,
};
export const BADGE_FROM_DB: Record<CircleBadge, CircleBadgeId> = {
  [CircleBadge.OWNER]: CIRCLE_BADGE.OWNER,
  [CircleBadge.ADMIN]: CIRCLE_BADGE.ADMIN,
};

/**
 * The circle's challenge as the app's `startChallenge` builds it: the
 * challenge's title as the label, its rule with the minutes filled in,
 * minutes only for prayer challenges, its length in days.
 *
 * `circleMinutes` is what the circle picked (`Circle.challengeMinutes`);
 * without it, the challenge's own default (the app's `ruleText` uses 30 when
 * the challenge has none).
 */
export function toCircleChallenge(
  challenge: ChallengeRow,
  startedOn: Date,
  circleMinutes: number | null = null,
): CircleChallenge {
  const prayer = challenge.kind === ChallengeKind.PRAYER;
  const picked = prayer ? (circleMinutes ?? challenge.minutes) : null;
  return {
    id: challenge.id,
    label: challenge.title,
    rule: challenge.rule.replace(
      '{minutes}',
      String(picked ?? challenge.minutes ?? DEFAULT_RULE_MINUTES),
    ),
    ...(picked !== null && { minutes: picked }),
    startedOn: localDateFromDb(startedOn),
    totalDays: challenge.days,
  };
}

/**
 * The minutes to store for a challenge: only prayer challenges have them,
 * and only when the circle picked some.
 */
export function minutesToStore(
  kind: ChallengeKind,
  minutes: number | undefined,
): number | null {
  return kind === ChallengeKind.PRAYER && minutes !== undefined
    ? minutes
    : null;
}

/** The colour a member has, by their place in join order. */
export function colorAt(index: number) {
  return AVATAR_COLORS[index % AVATAR_COLORS.length];
}

/**
 * Colours go by join order, so everyone in a circle has a different one
 * (seven colours; the eighth member shares the first one's).
 */
function toMember(
  row: MemberRow,
  index: number,
  board?: Board,
): CircleMemberView {
  // Only these two facts come from the board (4.6); nothing else about a member.
  const status = board?.members.find((m) => m.userId === row.userId);
  return {
    id: row.userId,
    name: row.user.name,
    color: colorAt(index),
    role: ROLE_FROM_DB[row.role],
    ...(row.badge && { badge: BADGE_FROM_DB[row.badge] }),
    doneToday: status?.doneToday ?? false,
    detail: status?.detail ?? '',
  };
}

/**
 * What `BoardService` needs to tell whether a cached board still fits this
 * circle row (the same challenge, start day, members and roles).
 */
export function boardExpectation(row: CircleRow): BoardExpectation {
  return {
    id: row.id,
    challengeId: row.challenge?.id ?? null,
    startedOn: row.challenge
      ? localDateFromDb(row.challengeStartOn ?? row.createdAt)
      : null,
    members: row.members.map((m) => ({ userId: m.userId, role: m.role })),
  };
}

export function toNotify(row: {
  notifyFinishes: boolean;
  notifyNudges: boolean;
  notifyEvening: boolean;
}): CircleNotify {
  return {
    finishes: row.notifyFinishes,
    nudges: row.notifyNudges,
    evening: row.notifyEvening,
  };
}

/** Same defaults as `CircleMember` and the app's `createCircle`. */
const DEFAULT_NOTIFY: CircleNotify = {
  finishes: true,
  nudges: true,
  evening: false,
};

/** Who is looking: their user id and time zone (for the invite's expiry day). */
export interface CircleViewer {
  userId: string;
  timeZone?: string | null;
  now?: Date;
}

/**
 * The circle's live invite code and its last day on the viewer's calendar,
 * or `null`s when there is none or it has expired.
 */
export function toInvite(
  invite: { code: string; expiresAt: Date } | undefined,
  viewer: Omit<CircleViewer, 'userId'>,
): { inviteCode: string | null; inviteExpiresOn: string | null } {
  const now = viewer.now ?? new Date();
  if (!invite || invite.expiresAt <= now) {
    return { inviteCode: null, inviteExpiresOn: null };
  }
  return {
    inviteCode: invite.code,
    inviteExpiresOn: inviteLastDay(invite.expiresAt, viewer.timeZone),
  };
}

/**
 * The last day a code works, on the viewer's calendar: the day of the
 * moment it expires (a code made at 10:00 on the 15th stops at 10:00 on the
 * 22nd, so the app's "expires in 7 days" holds).
 */
export function inviteLastDay(
  expiresAt: Date,
  timeZone?: string | null,
): string {
  return localToday(timeZone ?? undefined, expiresAt);
}

/**
 * A circle in the app's shape, as the viewer (a member) sees it. Only the
 * viewer's own `notify` switches are included. Every member sees the live
 * invite code (the app lets anyone in the circle share it); only owners and
 * admins can renew it.
 */
export function toCircle(
  row: CircleRow,
  viewer: string | CircleViewer,
  board?: Board,
): Circle {
  const v: CircleViewer =
    typeof viewer === 'string' ? { userId: viewer } : viewer;
  const viewerId = v.userId;
  const me = row.members.find((m) => m.userId === viewerId);
  let partner: PartnerInfo | null = null;
  if (row.type === CircleType.PARTNER) {
    const other = row.members.find((m) => m.userId !== viewerId);
    // Board (4.6): the shared streak and what the partner did today. `focus`
    // stays "": the app has no daily focus outside its sample data (it hides
    // the card when empty).
    const otherStatus = other
      ? board?.members.find((m) => m.userId === other.userId)
      : undefined;
    partner = {
      partnerId: other?.userId ?? '',
      streak: other ? (board?.streak ?? 0) : 0,
      focus: '',
      todayTracks: otherStatus?.todayTracks ?? [],
    };
    // 4.7: the partner (the only other member) stood in the gap for the viewer on the
    // viewer's today or yesterday. No note is kept with a cover.
    const mine = other
      ? board?.members.find((m) => m.userId === viewerId)
      : undefined;
    const coveredOn = mine?.covered
      ? mine.today
      : mine?.coveredYesterday
        ? addDays(mine.today, -1)
        : null;
    if (coveredOn) partner.stoodInGap = { note: '', date: coveredOn };
  }
  return {
    id: row.id,
    name: row.name,
    type: TYPE_FROM_DB[row.type],
    ...toInvite(row.invites[0], v),
    maxMembers: row.maxMembers,
    standInGapPerWeek: row.standInGapPerWeek,
    challenge: row.challenge
      ? toCircleChallenge(
          row.challenge,
          row.challengeStartOn ?? row.createdAt,
          row.challengeMinutes,
        )
      : null,
    members: row.members.map((m, i) => toMember(m, i, board)),
    testimonies: [],
    requests: [],
    partner,
    notify: me ? toNotify(me) : DEFAULT_NOTIFY,
  };
}

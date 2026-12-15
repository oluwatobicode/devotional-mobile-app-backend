/**
 * Circle shapes the app reads. Must match `Circle` and its parts in
 * lamb-app/src/lib/circles.ts. Block 4.4 fills what it can; the rest is
 * filled by later blocks (see `Circle` below).
 */

export const CIRCLE_TYPE = {
  FAMILY: 'family',
  GROUP: 'group',
  PARTNER: 'partner',
} as const;
export type CircleTypeId = (typeof CIRCLE_TYPE)[keyof typeof CIRCLE_TYPE];

export const CIRCLE_ROLE = {
  DOER: 'doer',
  SUPPORTER: 'supporter',
} as const;
export type CircleRoleId = (typeof CIRCLE_ROLE)[keyof typeof CIRCLE_ROLE];

export const CIRCLE_BADGE = {
  OWNER: 'owner',
  ADMIN: 'admin',
} as const;
export type CircleBadgeId = (typeof CIRCLE_BADGE)[keyof typeof CIRCLE_BADGE];

/** The app's `AvatarColor`, in the order members are given them. */
export const AVATAR_COLORS = [
  'green',
  'coral',
  'teal',
  'blue',
  'rose',
  'purple',
  'prayer',
] as const;
export type AvatarColor = (typeof AVATAR_COLORS)[number];

/** The circle's running challenge (the app's `CircleChallenge`). */
export type CircleChallenge = {
  id: string;
  label: string;
  rule: string;
  minutes?: number;
  /** The circle's first day, `YYYY-MM-DD` */
  startedOn: string;
  totalDays: number;
};

/**
 * One member as other members see them (the app's `Member`). Display
 * information only: never an email or anything private. `id` is the
 * member's user id; the app maps its own to `"me"`.
 */
export type CircleMemberView = {
  id: string;
  name: string;
  color: AvatarColor;
  role: CircleRoleId;
  badge?: CircleBadgeId;
  /** Always false until boards (4.6) */
  doneToday: boolean;
  /** Always "" until boards (4.6) */
  detail: string;
};

/** The caller's own switches for this circle (the app's `CircleNotify`). */
export type CircleNotify = {
  finishes: boolean;
  nudges: boolean;
  evening: boolean;
};

/**
 * The app's `Testimony` (block 4.8), as one member sees it. `answered` and `text` are the
 * author's words, decrypted only for members of the circle.
 */
export type Testimony = {
  id: string;
  /** The author's user id (the app maps its own to `"me"`) */
  memberId: string;
  /** When it was first shared (ISO) */
  date: string;
  /** "What prayer was answered?" (≤ 60 characters) */
  answered: string;
  /** "What happened" (≤ 5000 characters) */
  text: string;
  /** How many members said Amen */
  amens: number;
  /** The viewer said Amen (the app's `amens` list of `circleId:testimonyId` keys) */
  saidAmen: boolean;
  /** The author's prayer point; only on the viewer's own testimonies */
  pointId?: string;
};

/** The app's `CircleRequest` (block 4.8), as one member sees it. */
export type CircleRequest = {
  id: string;
  /** The asker's user id (the app maps its own to `"me"`) */
  memberId: string;
  /** ≤ 200 characters, decrypted only for members of the circle */
  text: string;
  createdAt: string;
  /** "I prayed for this" taps: one per member per day */
  prayedCount: number;
  /** The last day (`YYYY-MM-DD`, the viewer's calendar) the viewer prayed for it */
  prayedByMe?: string;
  answeredAt?: string;
  /** The asker's prayer point; only on the viewer's own requests */
  pointId?: string;
};

/** A page of GET /v1/circles/:id/testimonies (newest first). */
export type TestimonyPage = { items: Testimony[]; nextCursor: string | null };
/** A page of GET /v1/circles/:id/requests (newest first). */
export type CircleRequestPage = {
  items: CircleRequest[];
  nextCursor: string | null;
};

/**
 * What `GET /v1/circles/:id` (and every route that returns one circle) adds to the circle:
 * the newest testimonies and requests (`testimonies` / `requests`, at most 20 each, newest
 * first), the cursors to load older ones from the paginated lists, and the number of
 * testimonies (the wall's "12 answered prayers"). Never in `GET /v1/circles` or
 * `GET /v1/invites/:code`.
 */
export type CircleWall = {
  testimonies: Testimony[];
  requests: CircleRequest[];
  testimonyCount: number;
  testimoniesNextCursor: string | null;
  requestsNextCursor: string | null;
};

/**
 * The app's `PartnerInfo` (streak and today's tracks from 4.6, `stoodInGap` from 4.7).
 * `stoodInGap` is there when your partner stood in the gap for you on your today or
 * yesterday: `note` is always `""` (the server keeps no note with a cover) and `date` is the
 * day covered (`YYYY-MM-DD`, your calendar), so the app can remember it said thank you for
 * that one cover rather than for the circle forever.
 */
export type PartnerInfo = {
  partnerId: string;
  streak: number;
  focus: string;
  todayTracks: string[];
  stoodInGap?: { note: string; date: string };
};

/**
 * What the viewer did today (4.7), in the shape of the app's `useNudgedToday` and `useGaps`,
 * so a second phone or a reinstall knows it too. In `GET /v1/circles` and every route that
 * returns a circle.
 * - `nudgedToday`: user ids the viewer nudged in this circle today (their calendar);
 * - `gaps.coveredToday`: user ids the viewer stood in the gap for, on each one's today;
 * - `gaps.leftThisWeek`: `standInGapPerWeek` minus the viewer's covers in this circle this
 *   week (Monday to Sunday on the viewer's calendar), never below 0.
 */
export type CircleHelp = {
  nudgedToday: string[];
  gaps: { coveredToday: string[]; leftThisWeek: number };
};

/**
 * The app's `Circle`. Differences today, each filled by a later block:
 * - `inviteCode` / `inviteExpiresOn`: the circle's live code (4.5), shown to every member
 *   (the app lets anyone share it); `null` when it has expired or was never made, until an
 *   owner or admin asks for a new one;
 * - `testimonies` / `requests`: filled (with `testimonyCount` and the two cursors, see
 *   `CircleWall`) only for one circle; `[]` in the list (`GET /v1/circles`);
 * - `partner`: `null` for family and group circles; for partner circles a
 *   placeholder (`streak: 0`, `focus: ""`, `todayTracks: []`) until 4.6 / 4.7;
 * - members' `doneToday` / `detail`: `false` / `""` until 4.6 (boards).
 */
export type Circle = {
  id: string;
  name: string;
  type: CircleTypeId;
  /** `LAMBA-` + 4 characters, upper case; `null` when there is no live code */
  inviteCode: string | null;
  /** The day the code stops working (`YYYY-MM-DD`, the caller's time zone) */
  inviteExpiresOn: string | null;
  maxMembers: number;
  standInGapPerWeek: number;
  challenge: CircleChallenge | null;
  members: CircleMemberView[];
  testimonies: Testimony[];
  requests: CircleRequest[];
  partner: PartnerInfo | null;
  notify: CircleNotify;
} & Partial<Omit<CircleWall, 'testimonies' | 'requests'>> &
  Partial<CircleHelp>;

/**
 * GET /v1/invites/:code: what the join screens show before joining
 * (`circles/join/index.tsx`, `accept.tsx`, `full.tsx`). Nothing private: no member list,
 * no emails, no testimonies or requests; the owner only by name and avatar colour.
 */
export type InvitePreview = {
  /** The circle's id, so the app can tell it is already in it */
  id: string;
  /** The code, normalised (`LAMBA-7Q2K`) */
  code: string;
  name: string;
  type: CircleTypeId;
  /** People in the circle now */
  memberCount: number;
  maxMembers: number;
  /** `memberCount >= maxMembers`: accepting would be `409 CIRCLE_FULL` */
  full: boolean;
  /** The caller is already in the circle (accepting just returns it) */
  isMember: boolean;
  challenge: CircleChallenge | null;
  /** Who invited you, as the accept screen shows them */
  owner: { name: string; color: AvatarColor } | null;
  /** The day the code stops working (`YYYY-MM-DD`, the caller's time zone) */
  expiresOn: string;
};

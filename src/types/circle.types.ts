// circle shapes; must match the app's lib/circles.ts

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

// The app's `AvatarColor`, in the order members are given them.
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

// The circle's running challenge (the app's `CircleChallenge`).
export type CircleChallenge = {
  id: string;
  label: string;
  rule: string;
  minutes?: number;
  // The circle's first day, `YYYY-MM-DD`
  startedOn: string;
  totalDays: number;
};

// member as others see them; never email or private data
export type CircleMemberView = {
  id: string;
  name: string;
  color: AvatarColor;
  role: CircleRoleId;
  badge?: CircleBadgeId;
  // Always false until boards (4.6)
  doneToday: boolean;
  // Always "" until boards (4.6)
  detail: string;
};

// The caller's own switches for this circle (the app's `CircleNotify`).
export type CircleNotify = {
  finishes: boolean;
  nudges: boolean;
  evening: boolean;
};

// testimony text is decrypted only for circle members
export type Testimony = {
  id: string;
  // The author's user id (the app maps its own to `"me"`)
  memberId: string;
  // When it was first shared (ISO)
  date: string;
  // "What prayer was answered?" (≤ 60 characters)
  answered: string;
  // "What happened" (≤ 5000 characters)
  text: string;
  // How many members said Amen
  amens: number;
  // The viewer said Amen (the app's `amens` list of `circleId:testimonyId` keys)
  saidAmen: boolean;
  // The author's prayer point; only on the viewer's own testimonies
  pointId?: string;
};

// The app's `CircleRequest` (block 4.8), as one member sees it.
export type CircleRequest = {
  id: string;
  // The asker's user id (the app maps its own to `"me"`)
  memberId: string;
  // ≤ 200 characters, decrypted only for members of the circle
  text: string;
  createdAt: string;
  // "I prayed for this" taps: one per member per day
  prayedCount: number;
  // The last day (`YYYY-MM-DD`, the viewer's calendar) the viewer prayed for it
  prayedByMe?: string;
  answeredAt?: string;
  // The asker's prayer point; only on the viewer's own requests
  pointId?: string;
};

// A page of GET /v1/circles/:id/testimonies (newest first).
export type TestimonyPage = { items: Testimony[]; nextCursor: string | null };
// A page of GET /v1/circles/:id/requests (newest first).
export type CircleRequestPage = {
  items: CircleRequest[];
  nextCursor: string | null;
};

// wall: newest 20 testimonies and requests, one circle only
export type CircleWall = {
  testimonies: Testimony[];
  requests: CircleRequest[];
  testimonyCount: number;
  testimoniesNextCursor: string | null;
  requestsNextCursor: string | null;
};

// partner info; stoodInGap note is always "" and date is the day covered
export type PartnerInfo = {
  partnerId: string;
  streak: number;
  focus: string;
  todayTracks: string[];
  stoodInGap?: { note: string; date: string };
};

// what the viewer did today: nudges and gap covers
export type CircleHelp = {
  nudgedToday: string[];
  gaps: { coveredToday: string[]; leftThisWeek: number };
};

// the app's circle
export type Circle = {
  id: string;
  name: string;
  type: CircleTypeId;
  // `LAMBA-XXXX-XXXX` (older codes `LAMBA-XXXX`), upper case; `null` when there is no live code
  inviteCode: string | null;
  // The day the code stops working (`YYYY-MM-DD`, the caller's time zone)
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

// invite preview: nothing private, owner only by name and colour
export type InvitePreview = {
  // The circle's id, so the app can tell it is already in it
  id: string;
  // The code, normalised (`LAMBA-7Q2K`)
  code: string;
  name: string;
  type: CircleTypeId;
  // People in the circle now
  memberCount: number;
  maxMembers: number;
  // `memberCount >= maxMembers`: accepting would be `409 CIRCLE_FULL`
  full: boolean;
  // The caller is already in the circle (accepting just returns it)
  isMember: boolean;
  challenge: CircleChallenge | null;
  // Who invited you, as the accept screen shows them
  owner: { name: string; color: AvatarColor } | null;
  // The day the code stops working (`YYYY-MM-DD`, the caller's time zone)
  expiresOn: string;
};

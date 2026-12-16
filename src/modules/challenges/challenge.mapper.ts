import {
  ChallengeKind,
  type Prisma,
  Track,
} from '../../generated/prisma/client';
import {
  CHALLENGE_KIND,
  type ChallengeKindId,
  type ChallengeTemplate,
} from '../../types/challenge.types';

export const CHALLENGE_SELECT = {
  id: true,
  title: true,
  kind: true,
  days: true,
  rule: true,
  minutes: true,
  icon: true,
  color: true,
} as const satisfies Prisma.ChallengeSelect;

type ChallengeRow = Prisma.ChallengeGetPayload<{
  select: typeof CHALLENGE_SELECT;
}>;

const KIND_TO_DB: Record<ChallengeKindId, ChallengeKind> = {
  [CHALLENGE_KIND.PRAYER]: ChallengeKind.PRAYER,
  [CHALLENGE_KIND.READING]: ChallengeKind.READING,
};
const KIND_FROM_DB: Record<ChallengeKind, ChallengeKindId> = {
  [ChallengeKind.PRAYER]: CHALLENGE_KIND.PRAYER,
  [ChallengeKind.READING]: CHALLENGE_KIND.READING,
};

// reading challenges count the bible track, all others the prayer track
export function trackForKind(kind: ChallengeKindId): Track {
  return kind === CHALLENGE_KIND.READING ? Track.BIBLE : Track.PRAYER;
}

// A stored challenge in the app's shape (`minutes` left out when empty, as in the app's file).
export function toChallenge(row: ChallengeRow): ChallengeTemplate {
  return {
    id: row.id,
    title: row.title,
    kind: KIND_FROM_DB[row.kind],
    days: row.days,
    rule: row.rule,
    ...(row.minutes !== null && { minutes: row.minutes }),
    icon: row.icon,
    color: row.color,
  };
}

// The columns the seed owns for one challenge.
export function challengeColumns(c: ChallengeTemplate, sortOrder: number) {
  return {
    title: c.title,
    kind: KIND_TO_DB[c.kind],
    days: c.days,
    rule: c.rule,
    minutes: c.minutes ?? null,
    icon: c.icon,
    color: c.color,
    track: trackForKind(c.kind),
    sortOrder,
  };
}

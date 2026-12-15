/**
 * Challenge shapes the app reads. Must match the entries of `challenges` in
 * lamb-app/src/data/circles.json (`ChallengeTemplate` in lamb-app/src/lib/circles.ts).
 */

export const CHALLENGE_KIND = {
  PRAYER: 'prayer',
  READING: 'reading',
} as const;

export type ChallengeKindId =
  (typeof CHALLENGE_KIND)[keyof typeof CHALLENGE_KIND];

export type ChallengeTemplate = {
  id: string;
  title: string;
  kind: ChallengeKindId;
  days: number;
  /** "Pray {minutes} min daily": the app fills in {minutes} */
  rule: string;
  minutes?: number;
  icon: string;
  color: string;
};

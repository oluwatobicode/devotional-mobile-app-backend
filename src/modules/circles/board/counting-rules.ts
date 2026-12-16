// board counting rules: own day track only, own local day, supporters not counted
import { type LocalDate, addDays } from '../../../common/utils/dates';
import { CircleRole, Track } from '../../../generated/prisma/client';

// The furthest back a circle streak is counted (one query reads this much history).
export const MAX_CIRCLE_STREAK_DAYS = 366;

// The track a circle counts when it has no challenge (the app's `trackForChallenge(null)`).
export const DEFAULT_BOARD_TRACK: Track = Track.PRAYER;

// Supporters cheer; only doers are counted on the board and in the streak.
export function isCounted(role: CircleRole): boolean {
  return role === CircleRole.DOER;
}

// Done for the circle: their own tick for the track, or someone stood in the gap for them.
export function doneForCircle(done: boolean, covered: boolean): boolean {
  return done || covered;
}

// One counted member, as the streak sees them.
export type StreakMember = {
  // Their today, in their own time zone
  today: LocalDate;
  // The day they joined, on their own calendar: earlier days don't need them
  joinedOn: LocalDate;
  // Days they did the challenge's track (their own local days)
  done: ReadonlySet<LocalDate>;
  // Days someone stood in the gap for them in this circle
  covered: ReadonlySet<LocalDate>;
};

// circle today = earliest member today: a day isn't lost until everyone has had it
export function circleToday(
  members: readonly Pick<StreakMember, 'today'>[],
): LocalDate | null {
  let earliest: LocalDate | null = null;
  for (const { today } of members) {
    if (earliest === null || today < earliest) earliest = today;
  }
  return earliest;
}

// day kept when every counted member did the track or was covered
export function isCircleDayKept(
  members: readonly StreakMember[],
  day: LocalDate,
  startedOn: LocalDate,
): boolean {
  if (day < startedOn) return false;
  const due = members.filter((m) => m.joinedOn <= day);
  return (
    due.length > 0 &&
    due.every((m) => doneForCircle(m.done.has(day), m.covered.has(day)))
  );
}

// circle streak: kept days in a row from challenge start; only gap covers save a day
export function circleStreak(
  members: readonly StreakMember[],
  startedOn: LocalDate | null,
): number {
  const today = circleToday(members);
  if (startedOn === null || today === null) return 0;
  let day = isCircleDayKept(members, today, startedOn)
    ? today
    : addDays(today, -1);
  let count = 0;
  while (
    count < MAX_CIRCLE_STREAK_DAYS &&
    isCircleDayKept(members, day, startedOn)
  ) {
    count++;
    day = addDays(day, -1);
  }
  return count;
}

// The first day a streak can reach back to, for the query.
export function streakHistoryStart(today: LocalDate): LocalDate {
  return addDays(today, -(MAX_CIRCLE_STREAK_DAYS + 1));
}

// What a member's board line says (`Member.detail`).
export type DetailInput = {
  role: CircleRole;
  // The circle's track
  track: Track;
  done: boolean;
  covered: boolean;
  // Who stood in the gap for them today (a member's display name)
  coveredBy: string | null;
  // Minutes of their finished prayer sessions today
  prayedMinutes: number;
};

// line under a member's name; never anything they wrote
export function memberDetail(input: DetailInput): string {
  if (!isCounted(input.role)) return 'Cheering';
  if (input.done) {
    if (input.track === Track.BIBLE) return 'Read today';
    return input.prayedMinutes > 0
      ? `Prayed ${input.prayedMinutes} min`
      : 'Prayed today';
  }
  if (input.covered) {
    return input.coveredBy ? `Covered by ${input.coveredBy}` : 'Covered';
  }
  return '';
}

// app's chip labels for a partner's tracks, in this order
const TRACK_LABELS: readonly [Track, string][] = [
  [Track.BIBLE, 'Bible'],
  [Track.PRAYER, 'Prayer'],
  [Track.SERMONS, 'Sermons'],
];

// what the partner did today, as the app's partner screen shows it
export function todayTrackLabels(
  tracks: ReadonlySet<Track>,
  prayedMinutes: number,
): string[] {
  return TRACK_LABELS.filter(([track]) => tracks.has(track)).map(
    ([track, label]) =>
      track === Track.PRAYER && prayedMinutes > 0
        ? `${label} · ${prayedMinutes} min`
        : label,
  );
}

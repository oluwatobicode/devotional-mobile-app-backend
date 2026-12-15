/**
 * Counting rules for circle boards (backend.md §5 and §8, block 4.6). Pure functions, no
 * database: `board.service.ts` loads the rows and these decide what they mean.
 *
 * - **Which track counts** is the circle's challenge's `Challenge.track` (the app's
 *   `trackForChallenge`: a `reading` challenge counts Bible, everything else Prayer, so
 *   fasting and thanks count as prayer). A circle with no challenge counts Prayer, like the app.
 * - **Only the member's own `DayTrack` counts** (rules 1–3): a prayer counts for the person who
 *   prayed, one session counts for every circle, nothing is ticked per circle.
 * - **Each member is judged on their own local day** (`User.timezone`).
 * - **Supporters are not counted** (§8 "Roles"): they pray, nudge and cover, and never hold the
 *   circle back. Only doers are on the count.
 * - **A gap cover** (rule 4) makes a member's day count for the circle, not for their own streak.
 * - **The shared circle streak**: see `circleStreak`.
 */
import { type LocalDate, addDays } from '../../../common/utils/dates';
import { CircleRole, Track } from '../../../generated/prisma/client';

/** The furthest back a circle streak is counted (one query reads this much history). */
export const MAX_CIRCLE_STREAK_DAYS = 366;

/** The track a circle counts when it has no challenge (the app's `trackForChallenge(null)`). */
export const DEFAULT_BOARD_TRACK: Track = Track.PRAYER;

/** Supporters cheer; only doers are counted on the board and in the streak. */
export function isCounted(role: CircleRole): boolean {
  return role === CircleRole.DOER;
}

/** Done for the circle: their own tick for the track, or someone stood in the gap for them. */
export function doneForCircle(done: boolean, covered: boolean): boolean {
  return done || covered;
}

/** One counted member, as the streak sees them. */
export type StreakMember = {
  /** Their today, in their own time zone */
  today: LocalDate;
  /** The day they joined, on their own calendar: earlier days don't need them */
  joinedOn: LocalDate;
  /** Days they did the challenge's track (their own local days) */
  done: ReadonlySet<LocalDate>;
  /** Days someone stood in the gap for them in this circle */
  covered: ReadonlySet<LocalDate>;
};

/**
 * The day the circle is on: the **earliest** of its counted members' todays.
 *
 * A circle day D is only over when the last member's D has ended. Lagos reaches the 16th
 * while Los Angeles is still on the 15th; if the circle moved to the 16th with Lagos, the
 * 15th would count as missed while LA can still pray. So the circle waits for the member
 * furthest behind, and never calls a day lost before everyone has had all of it.
 */
export function circleToday(
  members: readonly Pick<StreakMember, 'today'>[],
): LocalDate | null {
  let earliest: LocalDate | null = null;
  for (const { today } of members) {
    if (earliest === null || today < earliest) earliest = today;
  }
  return earliest;
}

/**
 * A circle day is kept when every counted member who had joined by then did the track that
 * day (on their own calendar) or was covered. A day before the challenge started, or with
 * nobody to count, is never kept.
 */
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

/**
 * The shared circle streak (partner circles show it as `partner.streak`). The personal
 * streak's rule (`streakLength`, backend.md §4) applied to circle days: kept days in a row,
 * ending on the circle's today or, when today isn't kept yet, yesterday. Counted from the
 * challenge's `startedOn` only; no challenge, no streak. Personal grace days don't keep a
 * circle day; only gap covers do. At most `MAX_CIRCLE_STREAK_DAYS`.
 */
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

/** The first day a streak can reach back to, for the query. */
export function streakHistoryStart(today: LocalDate): LocalDate {
  return addDays(today, -(MAX_CIRCLE_STREAK_DAYS + 1));
}

/** What a member's board line says (`Member.detail`). */
export type DetailInput = {
  role: CircleRole;
  /** The circle's track */
  track: Track;
  done: boolean;
  covered: boolean;
  /** Who stood in the gap for them today (a member's display name) */
  coveredBy: string | null;
  /** Minutes of their finished prayer sessions today */
  prayedMinutes: number;
};

/**
 * The line under a member's name, in the app's words (`circles.json`: "Prayed 45 min",
 * "Read Psalm 23", "Cheering"). Only these few facts, never anything they wrote: no prayer
 * text, no notes, no points, no request.
 *
 * - supporter: "Cheering";
 * - done, prayer: "Prayed 30 min" (today's finished sessions), or "Prayed today" when the
 *   tick has no session (an imported day);
 * - done, Bible: "Read today" (what they read stays theirs);
 * - covered: "Covered by Bisi";
 * - not yet: "" (the app shows "Not yet" beside it already).
 */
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

/** The app's chip labels for a partner's tracks today (`PartnerInfo.todayTracks`), in this order. */
const TRACK_LABELS: readonly [Track, string][] = [
  [Track.BIBLE, 'Bible'],
  [Track.PRAYER, 'Prayer'],
  [Track.SERMONS, 'Sermons'],
];

/** `["Bible", "Prayer · 25 min"]`: what the partner did today, as the app's partner screen shows it. */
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

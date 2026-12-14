/**
 * Streak rules. A port of the app's `src/lib/progress.ts`, on `YYYY-MM-DD` strings instead of
 * phone-local `Date`s. Both repos test against `test/fixtures/streak-cases.json`; change the
 * rules in both places, and add a case there, or the app and the server will disagree.
 */
import {
  type LocalDate,
  addDays,
  localToday,
  monthOf,
} from '../../common/utils/dates';

/** Grace days each calendar month: a missed day that does not break the streak. */
export const GRACE_DAYS_PER_MONTH = 2;

/** What was done on each day: `{ "2026-12-10": ["bible", "prayer"] }`. */
export type DoneByDay<T extends string = string> = Record<
  LocalDate,
  readonly T[]
>;

/** Everything the streak rules look at. Field names match the app's `Progress`. */
export type StreakProgress<T extends string = string> = {
  done: DoneByDay<T>;
  /** The user's chosen tracks (`Preferences.tracks`). */
  plan: readonly T[];
  /** Days covered by a grace day. */
  graceUsed: readonly LocalDate[];
};

/** The `streak` part of the push response. */
export type StreakSummary = {
  /** The user's today, in their time zone. */
  today: LocalDate;
  /** Days in a row that kept the streak, ending today or yesterday. */
  current: number;
  /** Every chosen track was done today. */
  todayFull: boolean;
  /** Grace days left in today's calendar month. */
  graceDaysLeft: number;
};

/** Groups rows (e.g. `DayTrack`s) into `DoneByDay`. */
export function doneByDay<T extends string>(
  rows: Iterable<{ localDate: LocalDate; track: T }>,
): DoneByDay<T> {
  const done: Record<LocalDate, T[]> = {};
  for (const { localDate, track } of rows) {
    const list = (done[localDate] ??= []);
    if (!list.includes(track)) list.push(track);
  }
  return done;
}

/** A full day: every track in the plan was done. An empty plan never makes a full day. */
export function isFullDay<T extends string>(
  done: DoneByDay<T>,
  plan: readonly T[],
  date: LocalDate,
): boolean {
  const list = done[date] ?? [];
  return plan.length > 0 && plan.every((id) => list.includes(id));
}

/** A covered day keeps the streak going: it was full, or a grace day covers it. */
export function isCovered<T extends string>(
  { done, plan, graceUsed }: StreakProgress<T>,
  date: LocalDate,
): boolean {
  return isFullDay(done, plan, date) || graceUsed.includes(date);
}

/**
 * Covered days in a row, ending today or yesterday. If today is not covered yet the streak
 * is still alive, so counting starts from yesterday.
 */
export function streakLength<T extends string>(
  progress: StreakProgress<T>,
  today: LocalDate,
): number {
  let day = isCovered(progress, today) ? today : addDays(today, -1);
  let count = 0;
  while (isCovered(progress, day)) {
    count++;
    day = addDays(day, -1);
  }
  return count;
}

/** Grace days still available in the calendar month of `today`. */
export function graceDaysLeft(
  graceUsed: readonly LocalDate[],
  today: LocalDate,
): number {
  const month = monthOf(today);
  const usedThisMonth = graceUsed.filter((d) => monthOf(d) === month).length;
  return Math.max(0, GRACE_DAYS_PER_MONTH - usedThisMonth);
}

/** Yesterday was missed but the day before kept a streak going: worth spending a grace day. */
export function missedYesterday<T extends string>(
  progress: StreakProgress<T>,
  today: LocalDate,
): boolean {
  return (
    !isCovered(progress, addDays(today, -1)) &&
    isCovered(progress, addDays(today, -2))
  );
}

/**
 * Server check for a pushed `GraceDay` covering `date`. Matches the app, so the two never disagree:
 *
 * - The app only spends a grace day on yesterday (`spendGraceDay(today - 1)` on Today, when
 *   `missedYesterday` and `graceDaysLeft(graceUsed, today) > 0`). So the day it was spent ("used in")
 *   is the covered day + 1.
 * - It counts the limit with `graceDaysLeft(graceUsed, today)`: covered days that fall in the
 *   calendar month of the day it is spent.
 *
 * So a grace day for `date` is allowed when `graceDaysLeft(graceUsed, date + 1) > 0`. On 1 January
 * that counts January, so a third December grace day on 31 December is allowed, as in the app.
 * A day that already has a grace day is always fine (pushing it again changes nothing).
 */
export function canAddGraceDay(
  graceUsed: readonly LocalDate[],
  date: LocalDate,
): boolean {
  if (graceUsed.includes(date)) return true;
  return graceDaysLeft(graceUsed, graceDaySpentOn(date)) > 0;
}

/** The day the app spends a grace day covering `date`: the next day (it only covers yesterday). */
export function graceDaySpentOn(date: LocalDate): LocalDate {
  return addDays(date, 1);
}

/** The push response's `streak`, for the user's today. */
export function streakSummary<T extends string>(
  progress: StreakProgress<T>,
  today: LocalDate,
): StreakSummary {
  return {
    today,
    current: streakLength(progress, today),
    todayFull: isFullDay(progress.done, progress.plan, today),
    graceDaysLeft: graceDaysLeft(progress.graceUsed, today),
  };
}

/** `streakSummary` with today worked out from the user's time zone. */
export function streakSummaryInZone<T extends string>(
  progress: StreakProgress<T>,
  timeZone: string,
  now: Date = new Date(),
): StreakSummary {
  return streakSummary(progress, localToday(timeZone, now));
}

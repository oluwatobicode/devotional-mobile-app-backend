/**
 * Engagement rules (block 5.1, docs/backend.md §19 "Engagement"). Pure functions on
 * `YYYY-MM-DD` strings, so they can be unit tested without a database.
 *
 * - **Active day** = a local day with at least one `DayTrack` (any track). A finished prayer
 *   session makes one (backend.md §5); Bible and Sermons ticks are pushed by the app. Nothing
 *   else counts: a grace day is a missed day, and reading a chapter, watching part of a sermon or
 *   any other sync push without a tick does not.
 * - **Segment**, on the user's own calendar (`User.timezone`):
 *   `NEW` joined less than 14 days ago (whatever they did), else by days since the last active day:
 *   `ACTIVE` 0–6, `SLIPPING` 7–13, `INACTIVE` 14–29, `LAPSED` 30+ or never active.
 * - **Streak** = the app's and the sync push response's streak (`streakLength` in
 *   `sync/streak.ts`): covered days in a row ending today or yesterday.
 * - **Active days (30)** and **tracks used**: the 30 local days ending today (today included).
 */
import {
  type LocalDate,
  addDays,
  daysBetween,
  localToday,
  normalizeTimeZone,
  DEFAULT_TIMEZONE,
} from '../../common/utils/dates';
import { EngagementSegment, Track } from '../../generated/prisma/client';
import { doneByDay, isCovered, streakLength } from '../sync/streak';

/** Days after sign-up a user is `NEW`, whatever they did. */
export const NEW_USER_DAYS = 14;
/** Days since the last active day: below each limit, the segment named. */
export const ACTIVE_WITHIN_DAYS = 7;
export const SLIPPING_WITHIN_DAYS = 14;
export const INACTIVE_WITHIN_DAYS = 30;
/** The window for `activeDays30` and `tracksUsed`: 30 local days ending today. */
export const ACTIVITY_WINDOW_DAYS = 30;

/** Track order in `tracksUsed` (the enum's order). */
const TRACK_ORDER: readonly Track[] = [
  Track.BIBLE,
  Track.PRAYER,
  Track.SERMONS,
];

/**
 * The segment for a user whose local today is `today`.
 * `lastActiveOn` may be after `today` (the sync window allows one day ahead for travel): that's 0 days.
 */
export function engagementSegment(input: {
  joinedOn: LocalDate;
  lastActiveOn: LocalDate | null;
  today: LocalDate;
}): EngagementSegment {
  if (daysBetween(input.joinedOn, input.today) < NEW_USER_DAYS) {
    return EngagementSegment.NEW;
  }
  if (!input.lastActiveOn) return EngagementSegment.LAPSED;
  const since = Math.max(0, daysBetween(input.lastActiveOn, input.today));
  if (since < ACTIVE_WITHIN_DAYS) return EngagementSegment.ACTIVE;
  if (since < SLIPPING_WITHIN_DAYS) return EngagementSegment.SLIPPING;
  if (since < INACTIVE_WITHIN_DAYS) return EngagementSegment.INACTIVE;
  return EngagementSegment.LAPSED;
}

/** One day with ticks: the tracks done that day. */
export type ActiveDay = { localDate: LocalDate; tracks: readonly Track[] };

/** What the job reads for one user. `days` and `graceUsed` may start at `historyFrom`. */
export type EngagementInput = {
  timezone: string | null;
  createdAt: Date;
  /** `Preferences.tracks`; the sync default when the user has no preferences row. */
  plan: readonly Track[];
  /** Every active day on or after `historyFrom` (all of them when `historyFrom` is null). */
  days: readonly ActiveDay[];
  /** Grace days on or after `historyFrom`. */
  graceUsed: readonly LocalDate[];
  /** The latest active day ever (read on its own, it can be before `historyFrom`). */
  lastActiveOn: LocalDate | null;
  /** The first day loaded, or null when the whole history was loaded. */
  historyFrom: LocalDate | null;
};

/** One `UserEngagement` row's values. */
export type EngagementValues = {
  lastActiveOn: LocalDate | null;
  segment: EngagementSegment;
  streak: number;
  activeDays30: number;
  tracksUsed: Track[];
};

/** The time zone the rules use: the stored one, or Lagos when it is missing or unknown. */
export function engagementZone(timezone: string | null): string {
  return normalizeTimeZone(timezone) ?? DEFAULT_TIMEZONE;
}

/**
 * The row for one user at `now`. `needsFullHistory` is true when the streak reaches back to
 * `historyFrom`, so the days before it might extend it: the caller loads everything and calls
 * again with `historyFrom: null`.
 */
export function computeEngagement(
  input: EngagementInput,
  now: Date,
): EngagementValues & { needsFullHistory: boolean } {
  const zone = engagementZone(input.timezone);
  const today = localToday(zone, now);
  const joinedOn = localToday(zone, input.createdAt);

  const done = doneByDay(
    input.days.flatMap((d) =>
      d.tracks.map((track) => ({ localDate: d.localDate, track })),
    ),
  );
  const progress = { done, plan: input.plan, graceUsed: input.graceUsed };
  const streak = streakLength(progress, today);
  // The walk starts today (if covered) or yesterday and stops at the first uncovered day. If
  // that day is before the loaded history, it may well have been covered: load everything.
  const start = isCovered(progress, today) ? today : addDays(today, -1);
  const needsFullHistory =
    input.historyFrom !== null &&
    streak > 0 &&
    addDays(start, -streak) < input.historyFrom;

  const windowFrom = addDays(today, -(ACTIVITY_WINDOW_DAYS - 1));
  const inWindow = input.days.filter(
    (d) => d.localDate >= windowFrom && d.localDate <= today,
  );
  const used = new Set(inWindow.flatMap((d) => d.tracks));

  return {
    lastActiveOn: input.lastActiveOn,
    segment: engagementSegment({
      joinedOn,
      lastActiveOn: input.lastActiveOn,
      today,
    }),
    streak,
    activeDays30: new Set(inWindow.map((d) => d.localDate)).size,
    tracksUsed: TRACK_ORDER.filter((t) => used.has(t)),
    needsFullHistory,
  };
}

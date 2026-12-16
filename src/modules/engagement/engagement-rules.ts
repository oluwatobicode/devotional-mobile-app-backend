// engagement rules: active day = any day track; segments on the user's own calendar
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

// Days after sign-up a user is `NEW`, whatever they did.
export const NEW_USER_DAYS = 14;
// Days since the last active day: below each limit, the segment named.
export const ACTIVE_WITHIN_DAYS = 7;
export const SLIPPING_WITHIN_DAYS = 14;
export const INACTIVE_WITHIN_DAYS = 30;
// The window for `activeDays30` and `tracksUsed`: 30 local days ending today.
export const ACTIVITY_WINDOW_DAYS = 30;

// Track order in `tracksUsed` (the enum's order).
const TRACK_ORDER: readonly Track[] = [
  Track.BIBLE,
  Track.PRAYER,
  Track.SERMONS,
];

// segment for a user; last active after today counts as 0 days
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

// One day with ticks: the tracks done that day.
export type ActiveDay = { localDate: LocalDate; tracks: readonly Track[] };

// What the job reads for one user. `days` and `graceUsed` may start at `historyFrom`.
export type EngagementInput = {
  timezone: string | null;
  createdAt: Date;
  // `Preferences.tracks`; the sync default when the user has no preferences row.
  plan: readonly Track[];
  // Every active day on or after `historyFrom` (all of them when `historyFrom` is null).
  days: readonly ActiveDay[];
  // Grace days on or after `historyFrom`.
  graceUsed: readonly LocalDate[];
  // The latest active day ever (read on its own, it can be before `historyFrom`).
  lastActiveOn: LocalDate | null;
  // The first day loaded, or null when the whole history was loaded.
  historyFrom: LocalDate | null;
};

// One `UserEngagement` row's values.
export type EngagementValues = {
  lastActiveOn: LocalDate | null;
  segment: EngagementSegment;
  streak: number;
  activeDays30: number;
  tracksUsed: Track[];
};

// The time zone the rules use: the stored one, or Lagos when it is missing or unknown.
export function engagementZone(timezone: string | null): string {
  return normalizeTimeZone(timezone) ?? DEFAULT_TIMEZONE;
}

// one user's row; needsFullHistory means reload everything and call again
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
  // streak may reach past the loaded history: load everything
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

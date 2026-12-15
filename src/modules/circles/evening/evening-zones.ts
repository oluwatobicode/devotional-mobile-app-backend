import {
  DEFAULT_TIMEZONE,
  type LocalDate,
  addDays,
  normalizeTimeZone,
} from '../../../common/utils/dates';

/**
 * The local hour the circle evening summary goes out in (block 4.9, backend.md §14): any time
 * in the 23:00 hour of the member's own time zone (`User.timezone`), "end of day": the last
 * call before their day turns, and clear of the app's own 20:00 "streak ends tonight" alert.
 */
export const EVENING_LOCAL_HOUR = 23;

/**
 * True once `today` (the member's own local day, as the board counts it) is after the
 * challenge's last day: `startedOn` + `days` − 1 (day 1 is the start day, as the app's
 * `challengeDay`). The last day itself still gets the push. No challenge (`startedOn` null) or
 * no fixed length (`days` null or not positive) → never over.
 */
export function challengeOver(
  startedOn: LocalDate | null,
  days: number | null,
  today: LocalDate,
): boolean {
  if (!startedOn || !days || days <= 0) return false;
  return today > addDays(startedOn, days - 1);
}

const hourFormats = new Map<string, Intl.DateTimeFormat>();

/** The hour (0–23) it is in an IANA time zone at `now`. */
export function localHour(timeZone: string, now: Date): number {
  let format = hourFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    });
    hourFormats.set(timeZone, format);
  }
  const hour = format.formatToParts(now).find((p) => p.type === 'hour');
  return Number(hour?.value ?? NaN);
}

/**
 * Of the time zones stored on users (`User.timezone`, as written: the query matches them
 * exactly), the ones where it is `hour` o'clock at `now`. A value the runtime doesn't know is
 * read as Africa/Lagos, as the boards do (`normalizeTimeZone(…) ?? DEFAULT_TIMEZONE`), so the
 * member is asked at the same moment their board turns its day.
 *
 * Zones with half- and quarter-hour offsets (India +5:30, Nepal +5:45) are in the hour too:
 * a job that runs once an hour finds every zone in it exactly once a day (DST included,
 * since Intl knows the rules).
 */
export function zonesAtHour(
  storedZones: readonly string[],
  now: Date,
  hour: number = EVENING_LOCAL_HOUR,
): string[] {
  return storedZones.filter(
    (stored) =>
      localHour(normalizeTimeZone(stored) ?? DEFAULT_TIMEZONE, now) === hour,
  );
}

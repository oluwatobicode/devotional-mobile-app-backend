import {
  DEFAULT_TIMEZONE,
  type LocalDate,
  addDays,
  normalizeTimeZone,
} from '../../../common/utils/dates';

// evening push goes out in the 23:00 hour of the member's own time zone
export const EVENING_LOCAL_HOUR = 23;

// true once today is past the challenge's last day; last day still gets the push
export function challengeOver(
  startedOn: LocalDate | null,
  days: number | null,
  today: LocalDate,
): boolean {
  if (!startedOn || !days || days <= 0) return false;
  return today > addDays(startedOn, days - 1);
}

const hourFormats = new Map<string, Intl.DateTimeFormat>();

// The hour (0–23) it is in an IANA time zone at `now`.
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

// stored time zones where it is `hour` now; unknown zones read as lagos like boards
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

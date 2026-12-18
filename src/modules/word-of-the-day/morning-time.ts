import {
  DEFAULT_TIMEZONE,
  type LocalDate,
  normalizeTimeZone,
} from '../../common/utils/dates';
import { localHour } from '../circles/evening/evening-zones';

// local wall-clock time → utc instant, for scheduling pushes

const formats = new Map<string, Intl.DateTimeFormat>();

// how far the zone's wall clock is ahead of utc at `at`, in ms
export function zoneOffsetMs(zone: string, at: Date): number {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formats.set(zone, format);
  }
  const parts = format.formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

// the instant it is `hour`:00 on `date` in `zone` (a skipped dst hour lands an hour later)
export function localTimeToUtc(
  date: LocalDate,
  hour: number,
  zone: string,
): Date {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, hour);
  let t = wall - zoneOffsetMs(zone, new Date(wall));
  t = wall - zoneOffsetMs(zone, new Date(t));
  return new Date(t);
}

const HOUR_MS = 3_600_000;

// true in `hour`, or the first run after a dst jump skipped `hour` (hourly runs)
export function inLocalHourOrSkipped(
  zone: string,
  now: Date,
  hour: number,
): boolean {
  const current = localHour(zone, now);
  if (current === hour) return true;
  // the last run was before `hour` and this one is past it (e.g. troll 01:00 → 03:00)
  return (
    current > hour && localHour(zone, new Date(now.getTime() - HOUR_MS)) < hour
  );
}

// stored zones due for an hourly run at local `hour`; unknown zones read as lagos
export function zonesDueAtHour(
  storedZones: readonly string[],
  now: Date,
  hour: number,
): string[] {
  return storedZones.filter((stored) =>
    inLocalHourOrSkipped(
      normalizeTimeZone(stored) ?? DEFAULT_TIMEZONE,
      now,
      hour,
    ),
  );
}

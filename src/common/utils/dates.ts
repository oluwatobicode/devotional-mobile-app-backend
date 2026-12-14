export type LocalDate = string;

export const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Default time zone for users who haven't told us theirs. */
export const DEFAULT_TIMEZONE = 'Africa/Lagos';

/** Today's date in an IANA time zone, e.g. `localToday('Africa/Lagos')` → `"2026-12-12"`. */
export function localToday(
  timeZone: string = DEFAULT_TIMEZONE,
  now: Date = new Date(),
): LocalDate {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** True for a real calendar day in `YYYY-MM-DD` form (rejects `2026-02-30`). */
export function isLocalDate(value: string): value is LocalDate {
  if (!LOCAL_DATE_PATTERN.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

/** Whole days from 1970-01-01 to this calendar day. */
export function daysSinceEpoch(date: LocalDate): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/**
 * The canonical IANA name for a time zone (`"africa/lagos"` → `"Africa/Lagos"`),
 * or null if it isn't one the runtime knows.
 */
export function normalizeTimeZone(
  value: string | null | undefined,
): string | null {
  const zone = value?.trim();
  if (!zone) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
    }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The calendar day `days` after (or before, if negative) `date`. Pure calendar arithmetic, so DST never shifts it. */
export function addDays(date: LocalDate, days: number): LocalDate {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The Monday of the week that holds `date` (weeks run Monday to Sunday, as in the app). */
export function weekStart(date: LocalDate): LocalDate {
  const [y, m, d] = date.split('-').map(Number);
  const sinceMonday = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Sunday = 0
  return addDays(date, -sinceMonday);
}

/** Whole calendar days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  return daysSinceEpoch(to) - daysSinceEpoch(from);
}

/** `"2026-12-13"` → `"2026-12"`. */
export function monthOf(date: LocalDate): string {
  return date.slice(0, 7);
}

/** A Prisma `@db.Date` value (UTC midnight) → `YYYY-MM-DD`. */
export function localDateFromDb(value: Date): LocalDate {
  return value.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → the `Date` Prisma expects for a `@db.Date` column (UTC midnight). */
export function localDateToDb(date: LocalDate): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

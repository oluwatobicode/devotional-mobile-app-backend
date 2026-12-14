import { daysSinceEpoch, type LocalDate } from '../../common/utils/dates';

/**
 * Index of today's sermon in the newest-first list: one a day, wrapping.
 * Same as the app's `days % length` for every date from 1970 on; the modulo
 * is kept non-negative so a date before 1970 still picks a sermon.
 */
export function todaysSermonIndex(date: LocalDate, count: number): number {
  if (count <= 0) return -1;
  const days = daysSinceEpoch(date);
  return ((days % count) + count) % count;
}

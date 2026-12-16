import { daysSinceEpoch, type LocalDate } from '../../common/utils/dates';

// today's sermon index; non-negative modulo for dates before 1970
export function todaysSermonIndex(date: LocalDate, count: number): number {
  if (count <= 0) return -1;
  const days = daysSinceEpoch(date);
  return ((days % count) + count) % count;
}

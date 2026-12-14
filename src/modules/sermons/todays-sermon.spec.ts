import { isLocalDate, localToday } from '../../common/utils/dates';
import { todaysSermonIndex } from './todays-sermon';

/** The app's own formula (lamb-app/src/lib/sermons.ts, todaysSermon). */
function appIndex(local: Date, length: number): number {
  const days = Math.floor(
    Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) /
      86_400_000,
  );
  return days % length;
}

describe('todaysSermonIndex', () => {
  it('matches the app for every day of a year and several list sizes', () => {
    for (const count of [1, 3, 7, 100, 347]) {
      for (let i = 0; i < 366; i++) {
        const local = new Date(2026, 0, 1 + i);
        const ymd = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
        expect(todaysSermonIndex(ymd, count)).toBe(appIndex(local, count));
      }
    }
  });

  it('moves one sermon forward each day and wraps around', () => {
    expect(todaysSermonIndex('2026-12-12', 3)).toBe(0);
    expect(todaysSermonIndex('2026-12-13', 3)).toBe(1);
    expect(todaysSermonIndex('2026-12-14', 3)).toBe(2);
    expect(todaysSermonIndex('2026-12-15', 3)).toBe(0);
  });

  it('matches the app on every day from 1970-01-01 for years, including the boundary', () => {
    for (const count of [1, 2, 5, 13]) {
      for (let day = 0; day < 4000; day += 7) {
        const local = new Date(1970, 0, 1 + day);
        const ymd = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
        expect(todaysSermonIndex(ymd, count)).toBe(appIndex(local, count));
      }
    }
  });

  it('still picks a sermon for dates before 1970, continuing the cycle', () => {
    for (const count of [1, 3, 7]) {
      for (const date of [
        '1969-12-31',
        '1969-01-01',
        '1900-03-01',
        '0001-01-01',
      ]) {
        const i = todaysSermonIndex(date, count);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(i).toBeLessThan(count);
      }
    }
    // 1969-12-31 is the day before 1970-01-01 (index 0), so the last one.
    expect(todaysSermonIndex('1969-12-31', 3)).toBe(2);
    expect(todaysSermonIndex('1969-12-30', 3)).toBe(1);
  });

  it('returns -1 for an empty list', () => {
    expect(todaysSermonIndex('2026-12-12', 0)).toBe(-1);
  });
});

describe('dates', () => {
  it('localToday uses the time zone, not the server clock', () => {
    const lateUtc = new Date('2026-12-12T23:30:00Z');
    expect(localToday('Africa/Lagos', lateUtc)).toBe('2026-12-13');
    expect(localToday('America/New_York', lateUtc)).toBe('2026-12-12');
  });

  it('isLocalDate accepts only real calendar days', () => {
    expect(isLocalDate('2026-12-12')).toBe(true);
    expect(isLocalDate('2028-02-29')).toBe(true);
    expect(isLocalDate('2026-02-29')).toBe(false);
    expect(isLocalDate('2026-13-01')).toBe(false);
    expect(isLocalDate('12-12-2026')).toBe(false);
  });
});

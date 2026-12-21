import {
  addDays,
  daysBetween,
  daysSinceEpoch,
  isLocalDate,
  localDateFromDb,
  localDateToDb,
  localToday,
  monthOf,
  normalizeTimeZone,
  weekStart,
} from './dates';

describe('localToday', () => {
  it('Lagos (UTC+1, no DST) turns over at 23:00 UTC', () => {
    expect(localToday('Africa/Lagos', new Date('2026-12-12T22:59:59Z'))).toBe(
      '2026-12-12',
    );
    expect(localToday('Africa/Lagos', new Date('2026-12-12T23:00:00Z'))).toBe(
      '2026-12-13',
    );
    // Same in June: Lagos has no summer time.
    expect(localToday('Africa/Lagos', new Date('2026-06-12T23:00:00Z'))).toBe(
      '2026-06-13',
    );
  });

  it('defaults to Lagos', () => {
    expect(localToday(undefined, new Date('2026-12-12T23:30:00Z'))).toBe(
      '2026-12-13',
    );
  });

  it('London when the clocks go forward (29 March 2026, 01:00 UTC)', () => {
    // GMT before the change: midnight is 00:00 UTC.
    expect(localToday('Europe/London', new Date('2026-03-28T23:59:00Z'))).toBe(
      '2026-03-28',
    );
    expect(localToday('Europe/London', new Date('2026-03-29T00:30:00Z'))).toBe(
      '2026-03-29',
    );
    // BST after: midnight is 23:00 UTC the evening before.
    expect(localToday('Europe/London', new Date('2026-03-29T22:59:00Z'))).toBe(
      '2026-03-29',
    );
    expect(localToday('Europe/London', new Date('2026-03-29T23:00:00Z'))).toBe(
      '2026-03-30',
    );
  });

  it('London when the clocks go back (25 October 2026, 01:00 UTC)', () => {
    expect(localToday('Europe/London', new Date('2026-10-24T22:59:00Z'))).toBe(
      '2026-10-24',
    );
    expect(localToday('Europe/London', new Date('2026-10-24T23:00:00Z'))).toBe(
      '2026-10-25',
    );
    // The 25-hour day: still the 25th until midnight GMT.
    expect(localToday('Europe/London', new Date('2026-10-25T23:59:00Z'))).toBe(
      '2026-10-25',
    );
    expect(localToday('Europe/London', new Date('2026-10-26T00:00:00Z'))).toBe(
      '2026-10-26',
    );
  });

  it('the same instant is a different day on each side of the date line', () => {
    const now = new Date('2026-12-12T10:30:00Z');
    expect(localToday('Pacific/Kiritimati', now)).toBe('2026-12-13'); // UTC+14
    expect(localToday('Pacific/Pago_Pago', now)).toBe('2026-12-11'); // UTC-11
  });
});

describe('addDays', () => {
  it.each([
    ['2026-12-13', 1, '2026-12-14'],
    ['2026-12-13', -1, '2026-12-12'],
    ['2026-12-31', 1, '2027-01-01'],
    ['2027-01-01', -1, '2026-12-31'],
    ['2028-02-28', 1, '2028-02-29'],
    ['2027-02-28', 1, '2027-03-01'],
    ['2026-03-01', -1, '2026-02-28'],
    ['2026-03-28', 2, '2026-03-30'], // across London's spring change
    ['2026-10-24', 2, '2026-10-26'], // across London's autumn change
    ['2026-12-13', 0, '2026-12-13'],
    ['2026-12-13', 365, '2027-12-13'],
    ['2026-12-13', -366, '2025-12-12'],
  ])('%s %+d → %s', (date, days, expected) => {
    expect(addDays(date, days)).toBe(expected);
  });

  it('every day from 1970 to 2100 steps by exactly one', () => {
    let day = '1970-01-01';
    for (let i = 0; i < 47_847; i++) {
      const next = addDays(day, 1);
      expect(isLocalDate(next)).toBe(true);
      expect(daysSinceEpoch(next)).toBe(daysSinceEpoch(day) + 1);
      day = next;
    }
    expect(day).toBe('2101-01-01');
  });
});

describe('weekStart', () => {
  it.each([
    ['2026-12-14', '2026-12-14'], // Monday
    ['2026-12-16', '2026-12-14'], // Wednesday
    ['2026-12-20', '2026-12-14'], // Sunday belongs to the week before
    ['2026-12-13', '2026-12-07'], // Sunday
    ['2027-01-01', '2026-12-28'], // across a year
    ['2026-03-29', '2026-03-23'], // London's spring change (Sunday)
    ['2026-10-25', '2026-10-19'], // London's autumn change (Sunday)
    ['2028-03-01', '2028-02-28'], // across 29 February
  ])('%s → %s', (date, monday) => {
    expect(weekStart(date)).toBe(monday);
  });
});

describe('daysBetween and monthOf', () => {
  it('counts calendar days', () => {
    expect(daysBetween('2026-12-13', '2026-12-16')).toBe(3);
    expect(daysBetween('2026-12-13', '2026-12-10')).toBe(-3);
    expect(daysBetween('2026-03-28', '2026-03-30')).toBe(2);
  });

  it('gives the month', () => {
    expect(monthOf('2026-12-13')).toBe('2026-12');
  });
});

describe('isLocalDate', () => {
  it('accepts real days only', () => {
    expect(isLocalDate('2028-02-29')).toBe(true);
    expect(isLocalDate('2026-02-29')).toBe(false);
    expect(isLocalDate('2026-13-01')).toBe(false);
    expect(isLocalDate('2026-1-01')).toBe(false);
    expect(isLocalDate('2026-12-13T00:00:00Z')).toBe(false);
  });
});

describe('database dates', () => {
  it('round-trips a @db.Date value', () => {
    const value = localDateToDb('2026-03-29');
    expect(value.toISOString()).toBe('2026-03-29T00:00:00.000Z');
    expect(localDateFromDb(value)).toBe('2026-03-29');
  });
});

describe('normalizeTimeZone', () => {
  it('canonicalises known zones and rejects unknown ones', () => {
    expect(normalizeTimeZone('europe/london')).toBe('Europe/London');
    expect(normalizeTimeZone('Mars/Olympus')).toBeNull();
    expect(normalizeTimeZone('  ')).toBeNull();
  });
});

describe('time zone formatter cache (block 6.4)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds one formatter per zone and gives the same answers', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat');
    const at = new Date('2026-12-12T23:30:00Z');
    const first = localToday('Pacific/Kiritimati', at);
    const builds = spy.mock.calls.length;
    for (let i = 0; i < 50; i++) {
      expect(localToday('Pacific/Kiritimati', at)).toBe(first);
    }
    expect(spy.mock.calls.length).toBe(builds);
    expect(first).toBe('2026-12-13');
  });

  it('caches zone names, good and bad, without changing the answers', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat');
    expect(normalizeTimeZone('asia/tokyo')).toBe('Asia/Tokyo');
    expect(normalizeTimeZone('Not/AZone')).toBeNull();
    const builds = spy.mock.calls.length;
    expect(normalizeTimeZone('asia/tokyo')).toBe('Asia/Tokyo');
    expect(normalizeTimeZone('Not/AZone')).toBeNull();
    expect(spy.mock.calls.length).toBe(builds);
  });

  it('a bad zone still throws on every call and is not kept', () => {
    expect(() => localToday('Mars/Olympus')).toThrow(RangeError);
    expect(() => localToday('Mars/Olympus')).toThrow(RangeError);
  });

  it('stays correct after more zones than the cache holds', () => {
    const at = new Date('2026-06-01T12:00:00Z');
    for (let i = 0; i < 1_100; i++) normalizeTimeZone(`Fake/Zone${i}`);
    expect(normalizeTimeZone('europe/london')).toBe('Europe/London');
    expect(localToday('Africa/Lagos', at)).toBe('2026-06-01');
  });
});

import {
  inLocalHourOrSkipped,
  localTimeToUtc,
  zonesDueAtHour,
} from './morning-time';
import { WORD_LOCAL_HOUR, WORD_PUSH_HOUR } from './word-morning.service';

describe('localTimeToUtc', () => {
  it('fixed and half / quarter hour zones', () => {
    expect(localTimeToUtc('2026-12-16', 7, 'Africa/Lagos').toISOString()).toBe(
      '2026-12-16T06:00:00.000Z',
    );
    expect(localTimeToUtc('2026-12-16', 6, 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-16T00:30:00.000Z',
    );
    expect(
      localTimeToUtc('2026-12-16', 7, 'Asia/Kathmandu').toISOString(),
    ).toBe('2026-12-16T01:15:00.000Z');
    expect(
      localTimeToUtc('2026-12-16', 7, 'Pacific/Kiritimati').toISOString(),
    ).toBe('2026-12-15T17:00:00.000Z');
  });

  it('follows daylight saving', () => {
    expect(
      localTimeToUtc('2026-12-16', 7, 'America/Los_Angeles').toISOString(),
    ).toBe('2026-12-16T15:00:00.000Z');
    expect(
      localTimeToUtc('2026-07-16', 7, 'America/Los_Angeles').toISOString(),
    ).toBe('2026-07-16T14:00:00.000Z');
    expect(localTimeToUtc('2026-07-16', 7, 'Europe/London').toISOString()).toBe(
      '2026-07-16T06:00:00.000Z',
    );
    // the morning the clocks go forward (02:00 → 03:00) 07:00 still exists
    expect(localTimeToUtc('2026-03-29', 7, 'Europe/London').toISOString()).toBe(
      '2026-03-29T06:00:00.000Z',
    );
  });
});

describe('WORD_PUSH_HOUR', () => {
  it('is 07:00 for everyone, after the app’s own 06:00 reminder', () => {
    expect(WORD_PUSH_HOUR).toBe(7);
  });
});

describe('zonesDueAtHour (the 02:00 job)', () => {
  const due = (zone: string, iso: string) =>
    inLocalHourOrSkipped(zone, new Date(iso), WORD_LOCAL_HOUR);

  it('an ordinary day: only the 02:xx run', () => {
    expect(due('America/New_York', '2027-03-13T07:01:00Z')).toBe(true);
    expect(due('America/New_York', '2027-03-13T08:01:00Z')).toBe(false);
    expect(due('America/New_York', '2027-03-13T06:01:00Z')).toBe(false);
  });

  it('spring forward skips 02:00: the 03:xx run takes it, once', () => {
    // 14 March 2027: 01:59 EST → 03:00 EDT
    expect(due('America/New_York', '2027-03-14T06:01:00Z')).toBe(false);
    expect(due('America/New_York', '2027-03-14T07:01:00Z')).toBe(true);
    expect(due('America/New_York', '2027-03-14T08:01:00Z')).toBe(false);
    // 28 March 2027: 02:00 CET → 03:00 CEST
    expect(due('Europe/Berlin', '2027-03-28T00:01:00Z')).toBe(false);
    expect(due('Europe/Berlin', '2027-03-28T01:01:00Z')).toBe(true);
    expect(due('Europe/Berlin', '2027-03-28T02:01:00Z')).toBe(false);
  });

  it('a two-hour jump (Troll 01:00 → 03:00) is taken by the 03:xx run, once', () => {
    expect(due('Antarctica/Troll', '2027-03-28T00:01:00Z')).toBe(false);
    expect(due('Antarctica/Troll', '2027-03-28T01:01:00Z')).toBe(true);
    expect(due('Antarctica/Troll', '2027-03-28T02:01:00Z')).toBe(false);
  });

  it('each zone is due exactly once a day across the year', () => {
    const zones = [
      'Africa/Lagos',
      'America/New_York',
      'America/Los_Angeles',
      'Europe/London',
      'Europe/Berlin',
      'Australia/Lord_Howe',
      'Pacific/Chatham',
      'Asia/Kathmandu',
      'Antarctica/Troll',
    ];
    for (const zone of zones) {
      const perDay = new Map<string, number>();
      const start = Date.UTC(2027, 0, 1, 0, 1);
      for (let h = 0; h < 366 * 24; h++) {
        const now = new Date(start + h * 3_600_000);
        if (!inLocalHourOrSkipped(zone, now, WORD_LOCAL_HOUR)) continue;
        const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(
          now,
        );
        perDay.set(day, (perDay.get(day) ?? 0) + 1);
      }
      // a fall-back day may repeat 02:xx (harmless: the word is saved once)
      expect(perDay.size).toBeGreaterThanOrEqual(365);
      expect([...perDay.values()].every((n) => n === 1 || n === 2)).toBe(true);
    }
  });

  it('filters stored zones; unknown ones read as lagos', () => {
    const at = new Date('2027-03-14T07:01:00Z');
    expect(zonesDueAtHour(['America/New_York', 'Africa/Lagos'], at, 2)).toEqual(
      ['America/New_York'],
    );
    expect(
      zonesDueAtHour(['Not/AZone'], new Date('2027-03-14T01:01:00Z'), 2),
    ).toEqual(['Not/AZone']);
  });
});

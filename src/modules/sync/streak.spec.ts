import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { addDays, localToday } from '../../common/utils/dates';
import {
  GRACE_DAYS_PER_MONTH,
  type StreakProgress,
  canAddGraceDay,
  doneByDay,
  graceDaySpentOn,
  graceDaysLeft,
  isCovered,
  isFullDay,
  missedYesterday,
  streakLength,
  streakSummary,
  streakSummaryInZone,
} from './streak';

type StreakCase = {
  name: string;
  input: StreakProgress & { today: string; timeZone?: string; now?: string };
  expected: {
    streak: number;
    todayFull: boolean;
    todayCovered: boolean;
    graceDaysLeft: number;
    missedYesterday: boolean;
  };
};

type GraceDayCheck = {
  name: string;
  graceUsed: string[];
  date: string;
  allowed: boolean;
};

const shared = JSON.parse(
  readFileSync(join(__dirname, '../../../test/fixtures/streak-cases.json'), {
    encoding: 'utf8',
  }),
) as {
  graceDaysPerMonth: number;
  cases: StreakCase[];
  graceDayChecks: GraceDayCheck[];
};

const ALL = ['bible', 'prayer', 'sermons'] as const;
const full = (...days: string[]) =>
  Object.fromEntries(days.map((d) => [d, [...ALL]]));

describe('shared streak cases (test/fixtures/streak-cases.json)', () => {
  it('has cases and the same grace limit', () => {
    expect(shared.cases.length).toBeGreaterThan(20);
    expect(shared.graceDaysPerMonth).toBe(GRACE_DAYS_PER_MONTH);
  });

  it.each(shared.cases.map((c) => [c.name, c] as const))('%s', (_, c) => {
    const { today, timeZone, now, ...progress } = c.input;
    if (timeZone && now) {
      expect(localToday(timeZone, new Date(now))).toBe(today);
    }
    expect({
      streak: streakLength(progress, today),
      todayFull: isFullDay(progress.done, progress.plan, today),
      todayCovered: isCovered(progress, today),
      graceDaysLeft: graceDaysLeft(progress.graceUsed, today),
      missedYesterday: missedYesterday(progress, today),
    }).toEqual(c.expected);
  });
});

describe('streakSummary', () => {
  it('gives the push response shape', () => {
    const progress = {
      plan: ALL,
      done: full('2026-12-13', '2026-12-11'),
      graceUsed: ['2026-12-12'],
    };
    expect(streakSummary(progress, '2026-12-13')).toEqual({
      today: '2026-12-13',
      current: 3,
      todayFull: true,
      graceDaysLeft: 1,
    });
  });

  it('Lagos: the streak is read in the user’s day, not UTC', () => {
    const progress = {
      plan: ALL,
      done: full('2026-12-13', '2026-12-12'),
      graceUsed: [],
    };
    // 23:30 UTC on the 12th is 00:30 on the 13th in Lagos.
    const now = new Date('2026-12-12T23:30:00Z');
    expect(streakSummaryInZone(progress, 'Africa/Lagos', now)).toMatchObject({
      today: '2026-12-13',
      current: 2,
      todayFull: true,
    });
    expect(streakSummaryInZone(progress, 'UTC', now)).toMatchObject({
      today: '2026-12-12',
      current: 1,
      todayFull: true,
    });
  });

  it('London: a run through both clock changes is unbroken', () => {
    const spring = {
      plan: ALL,
      done: full('2026-03-28', '2026-03-29', '2026-03-30'),
      graceUsed: [],
    };
    // 23:30 UTC on 29 March is 00:30 BST on the 30th.
    expect(
      streakSummaryInZone(
        spring,
        'Europe/London',
        new Date('2026-03-29T23:30:00Z'),
      ),
    ).toMatchObject({ today: '2026-03-30', current: 3 });

    const autumn = {
      plan: ALL,
      done: full('2026-10-24', '2026-10-25'),
      graceUsed: [],
    };
    // 23:30 UTC on 24 October is 00:30 BST on the 25th; 23:30 UTC on the 25th is 23:30 GMT.
    for (const now of ['2026-10-24T23:30:00Z', '2026-10-25T23:30:00Z']) {
      expect(
        streakSummaryInZone(autumn, 'Europe/London', new Date(now)),
      ).toMatchObject({ today: '2026-10-25', current: 2, todayFull: true });
    }
    // The next evening in GMT the 25th is yesterday, so the streak still stands.
    expect(
      streakSummaryInZone(
        autumn,
        'Europe/London',
        new Date('2026-10-26T20:00:00Z'),
      ),
    ).toMatchObject({ today: '2026-10-26', current: 2, todayFull: false });
  });

  describe('a user who flies', () => {
    // Days are stored as the phone's local day when they were done, and today comes from the
    // time zone the user has now. A trip only shifts which day is "today".
    const progress = {
      plan: ALL,
      // 11th and 12th in Lagos, 13th done on arrival in Los Angeles.
      done: full('2026-12-11', '2026-12-12', '2026-12-13'),
      graceUsed: [],
    };

    it('flying west, today is behind home: the day done at home is not counted yet', () => {
      // The 13th was ticked early that morning in Lagos; in LA it is still the 12th.
      const now = new Date('2026-12-13T07:00:00Z'); // LA 23:00 on the 12th
      expect(
        streakSummaryInZone(progress, 'America/Los_Angeles', now),
      ).toMatchObject({ today: '2026-12-12', current: 2, todayFull: true });
      // Once LA reaches the 13th the whole run counts.
      const later = new Date('2026-12-13T20:00:00Z');
      expect(
        streakSummaryInZone(progress, 'America/Los_Angeles', later),
      ).toMatchObject({ today: '2026-12-13', current: 3 });
    });

    it('flying east across the date line skips a calendar day', () => {
      // Done on Friday the 11th in Honolulu, flew overnight, landed in Auckland on Sunday
      // the 13th: Saturday the 12th never happened for this user.
      const trip = {
        plan: ALL,
        done: full('2026-12-10', '2026-12-11'),
        graceUsed: [],
      };
      const landed = new Date('2026-12-12T20:00:00Z'); // Auckland 09:00 on the 13th
      const summary = streakSummaryInZone(trip, 'Pacific/Auckland', landed);
      expect(summary).toMatchObject({ today: '2026-12-13', current: 0 });
      // The app spends a grace day on the skipped day, which saves the streak.
      expect(missedYesterday(trip, summary.today)).toBe(true);
      expect(
        streakLength({ ...trip, graceUsed: ['2026-12-12'] }, summary.today),
      ).toBe(3);
    });

    it('flying west across the date line repeats a calendar day', () => {
      // Done on the 13th in Auckland, landed in Honolulu where it is the 12th again.
      const trip = {
        plan: ALL,
        done: full('2026-12-12', '2026-12-13'),
        graceUsed: [],
      };
      const landed = new Date('2026-12-13T05:00:00Z'); // Honolulu 19:00 on the 12th
      expect(
        streakSummaryInZone(trip, 'Pacific/Honolulu', landed),
      ).toMatchObject({ today: '2026-12-12', current: 1, todayFull: true });
      // Next day in Honolulu the 13th is already full.
      const nextDay = new Date('2026-12-13T20:00:00Z');
      expect(
        streakSummaryInZone(trip, 'Pacific/Honolulu', nextDay),
      ).toMatchObject({ today: '2026-12-13', current: 2, todayFull: true });
    });
  });
});

describe('canAddGraceDay (server check on a pushed GraceDay)', () => {
  it.each(shared.graceDayChecks.map((c) => [c.name, c] as const))(
    '%s',
    (_, c) => {
      expect(canAddGraceDay(c.graceUsed, c.date)).toBe(c.allowed);
      // The app's own check, on the day it spends the grace day (the day after).
      if (!c.graceUsed.includes(c.date)) {
        expect(graceDaysLeft(c.graceUsed, addDays(c.date, 1)) > 0).toBe(
          c.allowed,
        );
      }
    },
  );

  it('has checks for the month edges', () => {
    expect(shared.graceDayChecks.length).toBeGreaterThanOrEqual(8);
  });

  it('a grace day is spent the day after the day it covers', () => {
    expect(graceDaySpentOn('2026-12-31')).toBe('2027-01-01');
    expect(graceDaySpentOn('2028-02-28')).toBe('2028-02-29');
  });

  it('allows a third grace day for the old month on the 1st, as the app does', () => {
    // On 1 January the app counts January's grace days, so it will spend one on 31 December
    // even if December already has two. The server agrees.
    expect(graceDaysLeft(['2026-12-05', '2026-12-20'], '2027-01-01')).toBe(2);
    expect(canAddGraceDay(['2026-12-05', '2026-12-20'], '2026-12-31')).toBe(
      true,
    );
  });
});

describe('doneByDay', () => {
  it('groups rows by day and drops repeats', () => {
    expect(
      doneByDay([
        { localDate: '2026-12-13', track: 'PRAYER' },
        { localDate: '2026-12-13', track: 'BIBLE' },
        { localDate: '2026-12-13', track: 'PRAYER' },
        { localDate: '2026-12-12', track: 'SERMONS' },
      ]),
    ).toEqual({
      '2026-12-13': ['PRAYER', 'BIBLE'],
      '2026-12-12': ['SERMONS'],
    });
  });

  it('works with the database track names', () => {
    const done = doneByDay([
      { localDate: '2026-12-13', track: 'PRAYER' as const },
      { localDate: '2026-12-13', track: 'BIBLE' as const },
    ]);
    expect(isFullDay(done, ['BIBLE', 'PRAYER'], '2026-12-13')).toBe(true);
    expect(isFullDay(done, ['BIBLE', 'PRAYER', 'SERMONS'], '2026-12-13')).toBe(
      false,
    );
  });
});

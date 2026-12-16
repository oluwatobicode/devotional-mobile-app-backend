import { addDays } from '../../common/utils/dates';
import { EngagementSegment, Track } from '../../generated/prisma/client';
import {
  type ActiveDay,
  type EngagementInput,
  computeEngagement,
  engagementSegment,
  engagementZone,
} from './engagement-rules';

const { BIBLE, PRAYER, SERMONS } = Track;
const PLAN = [BIBLE, PRAYER];

/** 03:00 WAT on 15 March 2026 (02:00 UTC): the job's time. */
const NOW = new Date('2026-03-15T02:00:00Z');
const LAGOS_TODAY = '2026-03-15';

function input(over: Partial<EngagementInput> = {}): EngagementInput {
  return {
    timezone: 'Africa/Lagos',
    createdAt: new Date('2025-01-01T12:00:00Z'),
    plan: PLAN,
    days: [],
    graceUsed: [],
    lastActiveOn: null,
    historyFrom: null,
    ...over,
  };
}

/** Full days (every track in PLAN) for `count` days ending on `last`. */
function fullDays(last: string, count: number, tracks = PLAN): ActiveDay[] {
  return Array.from({ length: count }, (_, i) => ({
    localDate: addDays(last, -i),
    tracks,
  }));
}

describe('engagementSegment', () => {
  const old = '2025-01-01';
  const seg = (lastActiveOn: string | null, today = '2026-03-15') =>
    engagementSegment({ joinedOn: old, lastActiveOn, today });

  it('uses days since the last active day, with the documented edges', () => {
    expect(seg('2026-03-15')).toBe(EngagementSegment.ACTIVE); // 0
    expect(seg('2026-03-09')).toBe(EngagementSegment.ACTIVE); // 6
    expect(seg('2026-03-08')).toBe(EngagementSegment.SLIPPING); // 7
    expect(seg('2026-03-02')).toBe(EngagementSegment.SLIPPING); // 13
    expect(seg('2026-03-01')).toBe(EngagementSegment.INACTIVE); // 14
    expect(seg('2026-02-14')).toBe(EngagementSegment.INACTIVE); // 29
    expect(seg('2026-02-13')).toBe(EngagementSegment.LAPSED); // 30
    expect(seg('2024-06-01')).toBe(EngagementSegment.LAPSED);
  });

  it('never active and older than 14 days → LAPSED', () => {
    expect(seg(null)).toBe(EngagementSegment.LAPSED);
  });

  it('a day after today (travel leeway) counts as today', () => {
    expect(seg('2026-03-16')).toBe(EngagementSegment.ACTIVE);
  });

  it('NEW for the first 14 days, whatever they did', () => {
    const today = '2026-03-15';
    for (const [joinedOn, lastActiveOn, expected] of [
      ['2026-03-15', null, EngagementSegment.NEW],
      ['2026-03-02', null, EngagementSegment.NEW], // 13 days
      ['2026-03-02', '2026-03-15', EngagementSegment.NEW],
      ['2026-03-01', null, EngagementSegment.LAPSED], // 14 days, never active
      ['2026-03-01', '2026-03-14', EngagementSegment.ACTIVE],
      ['2026-03-01', '2026-03-03', EngagementSegment.SLIPPING],
    ] as const) {
      expect(engagementSegment({ joinedOn, lastActiveOn, today })).toBe(
        expected,
      );
    }
  });

  it('counts across month and year edges by calendar days', () => {
    const joinedOn = '2020-01-01';
    expect(
      engagementSegment({
        joinedOn,
        lastActiveOn: '2025-12-26',
        today: '2026-01-01',
      }),
    ).toBe(EngagementSegment.ACTIVE); // 6
    expect(
      engagementSegment({
        joinedOn,
        lastActiveOn: '2025-12-25',
        today: '2026-01-01',
      }),
    ).toBe(EngagementSegment.SLIPPING); // 7
    expect(
      engagementSegment({
        joinedOn,
        lastActiveOn: '2024-02-29',
        today: '2024-03-30',
      }),
    ).toBe(EngagementSegment.LAPSED); // 30, leap year
    expect(
      engagementSegment({
        joinedOn,
        lastActiveOn: '2024-03-01',
        today: '2024-03-30',
      }),
    ).toBe(EngagementSegment.INACTIVE); // 29
  });
});

describe('computeEngagement', () => {
  it('a user with no activity: no streak, nothing used', () => {
    expect(computeEngagement(input(), NOW)).toEqual({
      lastActiveOn: null,
      segment: EngagementSegment.LAPSED,
      streak: 0,
      activeDays30: 0,
      tracksUsed: [],
      needsFullHistory: false,
    });
  });

  it('a new user with no activity is NEW', () => {
    const r = computeEngagement(
      input({ createdAt: new Date('2026-03-14T20:00:00Z') }),
      NOW,
    );
    expect(r.segment).toBe(EngagementSegment.NEW);
  });

  it('uses the same streak as the sync response: today not done yet counts from yesterday', () => {
    const days = fullDays(addDays(LAGOS_TODAY, -1), 5);
    const r = computeEngagement(
      input({ days, lastActiveOn: days[0].localDate }),
      NOW,
    );
    expect(r.streak).toBe(5);
    expect(r.segment).toBe(EngagementSegment.ACTIVE);
    expect(r.activeDays30).toBe(5);
    expect(r.tracksUsed).toEqual([BIBLE, PRAYER]);
  });

  it('a part day (one track of two) is active but does not keep the streak', () => {
    const days: ActiveDay[] = [
      { localDate: '2026-03-14', tracks: [PRAYER] },
      ...fullDays('2026-03-13', 3),
    ];
    const r = computeEngagement(
      input({ days, lastActiveOn: '2026-03-14' }),
      NOW,
    );
    expect(r.streak).toBe(0);
    expect(r.activeDays30).toBe(4);
  });

  it('grace days keep the streak (across a month edge) but are not active days', () => {
    // 28 Feb full, 1 Mar grace, 2–14 Mar full.
    const days = [...fullDays('2026-03-14', 13), ...fullDays('2026-02-28', 1)];
    const r = computeEngagement(
      input({ days, graceUsed: ['2026-03-01'], lastActiveOn: '2026-03-14' }),
      NOW,
    );
    expect(r.streak).toBe(15);
    expect(r.activeDays30).toBe(14);
  });

  it('an empty plan never makes a streak (as in the app)', () => {
    const r = computeEngagement(
      input({
        plan: [],
        days: fullDays('2026-03-14', 3),
        lastActiveOn: '2026-03-14',
      }),
      NOW,
    );
    expect(r.streak).toBe(0);
    expect(r.activeDays30).toBe(3);
  });

  it('active days and tracks used cover the 30 days ending today, across a year edge', () => {
    const now = new Date('2026-01-10T02:00:00Z'); // 10 Jan in Lagos
    const days: ActiveDay[] = [
      { localDate: '2026-01-10', tracks: [SERMONS] },
      { localDate: '2025-12-12', tracks: [BIBLE] }, // 29 days back: in
      { localDate: '2025-12-11', tracks: [PRAYER] }, // 30 days back: out
      { localDate: '2026-01-11', tracks: [PRAYER] }, // tomorrow (travel): out
    ];
    const r = computeEngagement(
      input({ days, lastActiveOn: '2026-01-11' }),
      now,
    );
    expect(r.activeDays30).toBe(2);
    expect(r.tracksUsed).toEqual([BIBLE, SERMONS]);
    expect(r.segment).toBe(EngagementSegment.ACTIVE);
  });

  it('a streak across the new year', () => {
    const now = new Date('2026-01-02T02:00:00Z');
    const days = fullDays('2026-01-02', 5); // 29 Dec – 2 Jan, today done
    const r = computeEngagement(
      input({ days, lastActiveOn: '2026-01-02' }),
      now,
    );
    expect(r.streak).toBe(5);
  });

  describe("time zones: the user's own today at 03:00 WAT", () => {
    // 02:00 UTC on 15 March: 15 March in Lagos and Tokyo, still 14 March in Los Angeles
    // (19:00) and 14 March in Honolulu (16:00).
    const days = fullDays('2026-03-14', 3);

    it('Lagos: 14 March was yesterday, the streak is alive', () => {
      const r = computeEngagement(
        input({ days, lastActiveOn: '2026-03-14' }),
        NOW,
      );
      expect(r.streak).toBe(3);
    });

    it('Los Angeles: 14 March is today', () => {
      const r = computeEngagement(
        input({
          timezone: 'America/Los_Angeles',
          days,
          lastActiveOn: '2026-03-14',
        }),
        NOW,
      );
      expect(r.streak).toBe(3);
      expect(r.activeDays30).toBe(3);
    });

    it('Los Angeles: a streak ending 13 March is still alive (yesterday there), broken in Lagos', () => {
      const d = fullDays('2026-03-13', 4);
      const la = computeEngagement(
        input({
          timezone: 'America/Los_Angeles',
          days: d,
          lastActiveOn: '2026-03-13',
        }),
        NOW,
      );
      const lagos = computeEngagement(
        input({ days: d, lastActiveOn: '2026-03-13' }),
        NOW,
      );
      expect(la.streak).toBe(4);
      expect(lagos.streak).toBe(0);
    });

    it('Kiritimati (+14) is already on 15 March at 16:00', () => {
      const r = computeEngagement(
        input({
          timezone: 'Pacific/Kiritimati',
          days: fullDays('2026-03-13', 2),
          lastActiveOn: '2026-03-13',
        }),
        NOW,
      );
      expect(r.streak).toBe(0); // 14 March missed
    });

    it('London across the DST change (29 March 2026)', () => {
      const now = new Date('2026-03-30T02:00:00Z'); // 03:00 BST on 30 March
      const r = computeEngagement(
        input({
          timezone: 'Europe/London',
          days: fullDays('2026-03-29', 4),
          lastActiveOn: '2026-03-29',
        }),
        now,
      );
      expect(r.streak).toBe(4);
    });

    it("NEW is counted on the user's calendar", () => {
      // Joined 1 March 23:30 UTC: 2 March in Lagos, 1 March in Los Angeles. At NOW that is
      // 13 days in both (15 − 2 in Lagos, 14 − 1 in LA): NEW. A day later Lagos is at 14.
      const createdAt = new Date('2026-03-01T23:30:00Z');
      const later = new Date('2026-03-16T02:00:00Z');
      expect(computeEngagement(input({ createdAt }), NOW).segment).toBe(
        EngagementSegment.NEW,
      );
      expect(computeEngagement(input({ createdAt }), later).segment).toBe(
        EngagementSegment.LAPSED,
      );
      expect(
        computeEngagement(
          input({ createdAt, timezone: 'America/Los_Angeles' }),
          NOW,
        ).segment,
      ).toBe(EngagementSegment.NEW);
    });

    it('an unknown or missing zone counts as Lagos', () => {
      expect(engagementZone('Mars/Olympus')).toBe('Africa/Lagos');
      expect(engagementZone(null)).toBe('Africa/Lagos');
      expect(engagementZone('america/los_angeles')).toBe('America/Los_Angeles');
    });
  });

  describe('loaded window', () => {
    it('asks for the whole history when the streak reaches the first loaded day', () => {
      const historyFrom = '2026-03-01';
      const days = fullDays('2026-03-14', 14); // 1–14 March, all loaded
      const r = computeEngagement(
        input({ days, lastActiveOn: '2026-03-14', historyFrom }),
        NOW,
      );
      expect(r.streak).toBe(14);
      expect(r.needsFullHistory).toBe(true);
    });

    it('does not when the first uncovered day is inside the window', () => {
      const historyFrom = '2026-02-28';
      const days = fullDays('2026-03-14', 14);
      const r = computeEngagement(
        input({ days, lastActiveOn: '2026-03-14', historyFrom }),
        NOW,
      );
      expect(r.needsFullHistory).toBe(false);
    });

    it('today covered: the walk starts today', () => {
      const days = fullDays('2026-03-15', 15); // 1–15 March
      expect(
        computeEngagement(
          input({
            days,
            lastActiveOn: '2026-03-15',
            historyFrom: '2026-02-28',
          }),
          NOW,
        ).needsFullHistory,
      ).toBe(false);
      expect(
        computeEngagement(
          input({
            days,
            lastActiveOn: '2026-03-15',
            historyFrom: '2026-03-01',
          }),
          NOW,
        ).needsFullHistory,
      ).toBe(true);
    });

    it('no streak never needs more', () => {
      expect(
        computeEngagement(input({ historyFrom: '2026-03-14' }), NOW)
          .needsFullHistory,
      ).toBe(false);
    });
  });
});

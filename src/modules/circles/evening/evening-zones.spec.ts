import {
  EVENING_LOCAL_HOUR,
  challengeOver,
  localHour,
  zonesAtHour,
} from './evening-zones';

const at = (iso: string) => new Date(iso);

describe('localHour', () => {
  it('reads the hour on the zone’s own clock', () => {
    const now = at('2026-12-15T19:30:00Z');
    expect(localHour('Africa/Lagos', now)).toBe(20); // UTC+1
    expect(localHour('Europe/London', now)).toBe(19); // GMT in December
    expect(localHour('America/Los_Angeles', now)).toBe(11); // UTC−8
    expect(localHour('UTC', now)).toBe(19);
  });

  it('uses 0–23, never 24', () => {
    expect(localHour('UTC', at('2026-12-15T00:10:00Z'))).toBe(0);
    expect(localHour('UTC', at('2026-12-15T23:59:00Z'))).toBe(23);
  });

  it('follows daylight saving time', () => {
    // London is BST (UTC+1) in July, GMT in December.
    expect(localHour('Europe/London', at('2026-07-15T19:00:00Z'))).toBe(20);
    expect(localHour('Europe/London', at('2026-12-15T19:00:00Z'))).toBe(19);
  });
});

describe('zonesAtHour', () => {
  const stored = [
    'Africa/Lagos',
    'Europe/London',
    'America/Los_Angeles',
    'Asia/Kolkata',
    'Asia/Kathmandu',
    'Pacific/Kiritimati',
    'Pacific/Honolulu',
  ];

  it('defaults to the 23:00 hour (end of day)', () => {
    expect(EVENING_LOCAL_HOUR).toBe(23);
  });

  it('keeps only the zones in the 23:00 hour', () => {
    expect(zonesAtHour(stored, at('2026-12-15T22:00:00Z'))).toEqual([
      'Africa/Lagos',
    ]);
    expect(zonesAtHour(stored, at('2026-12-15T23:01:00Z'))).toEqual([
      'Europe/London',
    ]);
    expect(zonesAtHour(stored, at('2026-12-16T07:01:00Z'))).toEqual([
      'America/Los_Angeles',
    ]);
  });

  it('finds half- and quarter-hour zones when the job runs on the hour', () => {
    // 17:30 UTC is 23:00 in Kolkata (+5:30); the 18:01 run finds it at 23:31.
    expect(zonesAtHour(stored, at('2026-12-15T18:01:00Z'))).toEqual([
      'Asia/Kolkata',
      'Asia/Kathmandu', // +5:45 → 23:46
    ]);
    // The 17:01 run is 22:31 / 22:46 there: not yet.
    expect(zonesAtHour(stored, at('2026-12-15T17:01:00Z'))).toEqual([]);
  });

  it('finds zones a day apart at the same moment (+14 and −10)', () => {
    // 09:00 UTC: 23:00 on the 15th in Kiritimati, 23:00 on the 14th in Honolulu.
    expect(zonesAtHour(stored, at('2026-12-15T09:01:00Z'))).toEqual([
      'Pacific/Kiritimati',
      'Pacific/Honolulu',
    ]);
  });

  it('each zone is found by exactly one hourly run a day', () => {
    const runs = Array.from(
      { length: 24 },
      (_, h) => new Date(Date.UTC(2026, 11, 15, h, 1)),
    );
    for (const zone of stored) {
      const hits = runs.filter((now) => zonesAtHour([zone], now).length);
      expect(hits).toHaveLength(1);
    }
  });

  it('reads an unknown zone as Lagos, as the boards do, and keeps the stored spelling', () => {
    const now = at('2026-12-15T22:00:00Z');
    expect(zonesAtHour(['Mars/Olympus', 'africa/lagos'], now)).toEqual([
      'Mars/Olympus',
      'africa/lagos',
    ]);
    expect(zonesAtHour(['Mars/Olympus'], at('2026-12-15T12:00:00Z'))).toEqual(
      [],
    );
  });

  it('takes another hour', () => {
    expect(
      zonesAtHour(['Africa/Lagos'], at('2026-12-15T20:00:00Z'), 21),
    ).toEqual(['Africa/Lagos']);
  });
});

describe('challengeOver', () => {
  it('runs through the last day (start + days − 1) and is over the day after', () => {
    // prayer-21 from 1 November: day 21 is 21 November.
    expect(challengeOver('2026-11-01', 21, '2026-11-01')).toBe(false);
    expect(challengeOver('2026-11-01', 21, '2026-11-21')).toBe(false);
    expect(challengeOver('2026-11-01', 21, '2026-11-22')).toBe(true);
    expect(challengeOver('2026-11-01', 21, '2027-01-05')).toBe(true);
  });

  it('crosses months and years', () => {
    expect(challengeOver('2026-12-20', 30, '2027-01-18')).toBe(false);
    expect(challengeOver('2026-12-20', 30, '2027-01-19')).toBe(true);
  });

  it('a one-day challenge is over the next day', () => {
    expect(challengeOver('2026-11-10', 1, '2026-11-10')).toBe(false);
    expect(challengeOver('2026-11-10', 1, '2026-11-11')).toBe(true);
  });

  it('no challenge or no fixed length: never over', () => {
    expect(challengeOver(null, 21, '2030-01-01')).toBe(false);
    expect(challengeOver('2026-11-01', null, '2030-01-01')).toBe(false);
    expect(challengeOver('2026-11-01', 0, '2030-01-01')).toBe(false);
  });
});

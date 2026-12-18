import { addDays } from '../../common/utils/dates';
import {
  detectMoment,
  type MomentInput,
  readingBonus,
  repeatPenalty,
  type ScoreContext,
  scoreVerse,
  weighted,
} from './scorer';
import type { ThemeProfile } from './theme-profile';

const DATE = '2026-06-16';
const NOW = new Date('2026-06-16T01:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const profile = (scores: ThemeProfile['scores']): ThemeProfile => ({
  scores,
  parts: {},
});

const ctx = (over: Partial<ScoreContext> = {}): ScoreContext => ({
  date: DATE,
  profile: profile({}),
  readingBook: null,
  season: null,
  moment: null,
  lastShown: new Map(),
  ...over,
});

const verse = (over: Partial<{ id: string; book: string; themes: string[]; seasons: string[] }> = {}) => ({
  id: 'PHP.4.13',
  book: 'PHP',
  themes: [] as string[],
  seasons: [] as string[],
  ...over,
}); // prettier-ignore

describe('scoreVerse terms', () => {
  it('themes: only the best 2 of the verse’s themes count, weight 1.0', () => {
    const s = scoreVerse(
      verse({ themes: ['peace', 'anxiety', 'hope', 'joy'] }),
      ctx({
        profile: profile({ peace: 0.4, anxiety: 1, hope: 0.6, joy: 0.5 }),
      }),
    );
    expect(s.terms.themes).toBeCloseTo(1.6, 10);
    expect(s.bestThemes).toEqual(['anxiety', 'hope']);
    expect(s.total).toBeCloseTo(1.6, 10);
  });

  it('themes: unknown and zero themes add nothing', () => {
    const s = scoreVerse(
      verse({ themes: ['made-up', 'joy'] }),
      ctx({ profile: profile({ peace: 1 }) }),
    );
    expect(s.terms.themes).toBe(0);
    expect(s.bestThemes).toEqual([]);
  });

  it('reading: 1.0 same book, 0.5 same section, weight 0.6', () => {
    expect(readingBonus('PHP', 'PHP')).toBe(1);
    expect(readingBonus('ROM', 'PHP')).toBe(0.5);
    expect(readingBonus('PSA', 'PHP')).toBe(0);
    expect(readingBonus('PSA', null)).toBe(0);
    expect(readingBonus('MAT', 'JHN')).toBe(0.5);
    expect(readingBonus('ACT', 'JHN')).toBe(0);
    const s = scoreVerse(verse(), ctx({ readingBook: 'PHP' }));
    expect(s.total).toBeCloseTo(0.6, 10);
  });

  it('season: 1.0 when the verse has the season, weight 0.4', () => {
    expect(scoreVerse(verse({ seasons: ['advent'] }), ctx({ season: 'advent' })).total).toBeCloseTo(0.4, 10);
    expect(scoreVerse(verse({ seasons: ['easter'] }), ctx({ season: 'advent' })).total).toBe(0);
    expect(scoreVerse(verse({ seasons: ['advent'] }), ctx()).total).toBe(0);
  }); // prettier-ignore

  it('moment: 1.0 when the verse has a boosted theme, weight 0.8', () => {
    const cases = [
      [{ kind: 'missedYesterday' }, 'restoration'],
      [{ kind: 'milestone', days: 30 }, 'joy'],
      [{ kind: 'answeredPrayer' }, 'thanksgiving'],
      [{ kind: 'waitingPrayer' }, 'waiting'],
    ] as const;
    for (const [moment, theme] of cases) {
      expect(scoreVerse(verse({ themes: [theme] }), ctx({ moment })).total).toBeCloseTo(0.8, 10);
      expect(scoreVerse(verse({ themes: ['purity'] }), ctx({ moment })).total).toBe(0);
    }
  }); // prettier-ignore

  it('repeat: −2.0 if shown in the last 90 days, −1.0 in the last 180, none after', () => {
    expect(repeatPenalty(undefined, DATE)).toBe(0);
    expect(repeatPenalty(addDays(DATE, -1), DATE)).toBe(1);
    expect(repeatPenalty(addDays(DATE, -90), DATE)).toBe(1);
    expect(repeatPenalty(addDays(DATE, -91), DATE)).toBe(0.5);
    expect(repeatPenalty(addDays(DATE, -180), DATE)).toBe(0.5);
    expect(repeatPenalty(addDays(DATE, -181), DATE)).toBe(0);
    // the same day (its own row) is no repeat
    expect(repeatPenalty(DATE, DATE)).toBe(0);
    const recent = scoreVerse(verse(), ctx({ lastShown: new Map([['PHP.4.13', addDays(DATE, -10)]]) }));
    expect(recent.total).toBe(-2);
    const older = scoreVerse(verse(), ctx({ lastShown: new Map([['PHP.4.13', addDays(DATE, -100)]]) }));
    expect(older.total).toBe(-1);
  }); // prettier-ignore

  it('all terms add up', () => {
    const s = scoreVerse(
      verse({ book: 'PHP', themes: ['joy', 'peace'], seasons: ['advent'] }),
      ctx({
        profile: profile({ joy: 1, peace: 0.5 }),
        readingBook: 'ROM',
        season: 'advent',
        moment: { kind: 'milestone', days: 7 },
        lastShown: new Map([['PHP.4.13', addDays(DATE, -120)]]),
      }),
    );
    expect(s.terms).toEqual({ themes: 1.5, reading: 0.5, season: 1, moment: 1, repeat: 0.5 });
    expect(s.total).toBeCloseTo(1.5 + 0.3 + 0.4 + 0.8 - 1, 10);
    expect(weighted(s.terms).total).toBeCloseTo(s.total, 10);
  }); // prettier-ignore
});

describe('detectMoment (only one, in order)', () => {
  const days = (...ago: number[]) => new Set(ago.map((n) => addDays(DATE, -n)));
  const base = (over: Partial<MomentInput> = {}): MomentInput => ({
    date: DATE,
    today: DATE,
    now: NOW,
    progress: { done: {}, plan: ['BIBLE'], graceUsed: [] },
    activeDays: new Set(),
    prayerPoints: [],
    ...over,
  });
  const full = (...ago: number[]) =>
    Object.fromEntries(ago.map((n) => [addDays(DATE, -n), ['BIBLE']]));
  const run = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('missed yesterday after being active the week before', () => {
    expect(detectMoment(base({ activeDays: days(2, 3) }))).toEqual({ kind: 'missedYesterday' });
    // never active lately: nothing to come back from
    expect(detectMoment(base({ activeDays: days(9) }))).toBeNull();
    // a grace day covers yesterday
    expect(
      detectMoment(base({ activeDays: days(2), progress: { done: {}, plan: ['BIBLE'], graceUsed: [addDays(DATE, -1)] } })),
    ).toBeNull();
  }); // prettier-ignore

  it('day moments wait until yesterday is over (tomorrow’s word)', () => {
    const tomorrow = addDays(DATE, 1);
    expect(
      detectMoment(base({ date: tomorrow, activeDays: days(1, 2) })),
    ).toBeNull();
  });

  it('milestone: a streak of 7, 30 or 100 ending yesterday', () => {
    for (const n of [7, 30, 100]) {
      const ago = run(n);
      expect(
        detectMoment(base({ activeDays: days(...ago), progress: { done: full(...ago), plan: ['BIBLE'], graceUsed: [] } })),
      ).toEqual({ kind: 'milestone', days: n });
    }
    const eight = run(8);
    expect(
      detectMoment(base({ activeDays: days(...eight), progress: { done: full(...eight), plan: ['BIBLE'], graceUsed: [] } })),
    ).toBeNull();
  }); // prettier-ignore

  it('answered prayer in the last 3 days, then a prayer waiting 30+ days', () => {
    expect(
      detectMoment(base({ prayerPoints: [{ createdAt: daysAgo(40), answeredAt: daysAgo(2) }] })),
    ).toEqual({ kind: 'answeredPrayer' });
    expect(
      detectMoment(base({ prayerPoints: [{ createdAt: daysAgo(40), answeredAt: daysAgo(4) }] })),
    ).toBeNull();
    expect(
      detectMoment(base({ prayerPoints: [{ createdAt: daysAgo(31), answeredAt: null }] })),
    ).toEqual({ kind: 'waitingPrayer' });
    expect(
      detectMoment(base({ prayerPoints: [{ createdAt: daysAgo(29), answeredAt: null }] })),
    ).toBeNull();
  }); // prettier-ignore

  it('the order is missed, milestone, answered, waiting', () => {
    const points = [
      { createdAt: daysAgo(40), answeredAt: daysAgo(1) },
      { createdAt: daysAgo(40), answeredAt: null },
    ];
    expect(detectMoment(base({ activeDays: days(2), prayerPoints: points }))?.kind).toBe('missedYesterday');
    const seven = run(7);
    expect(
      detectMoment(base({ activeDays: days(...seven), progress: { done: full(...seven), plan: ['BIBLE'], graceUsed: [] }, prayerPoints: points }))?.kind,
    ).toBe('milestone');
    expect(detectMoment(base({ prayerPoints: points }))?.kind).toBe('answeredPrayer');
  }); // prettier-ignore
});

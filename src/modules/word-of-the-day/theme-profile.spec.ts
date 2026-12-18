import {
  buildProfile,
  collectSignals,
  decay,
  type ProfileInput,
  type Signal,
  SIGNAL_WEIGHTS,
  topSource,
} from './theme-profile';

const NOW = new Date('2026-12-16T02:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const EMPTY: ProfileInput = {
  tracks: [],
  prayerPoints: [],
  sermonsWatched: [],
  chapterReads: [],
  challenges: [],
  feedback: [],
};

const sum = (signals: Signal[], theme: string, source?: string) =>
  signals
    .filter((s) => s.theme === theme && (!source || s.source === source))
    .reduce((a, s) => a + s.weight, 0);

describe('decay (7-day half-life)', () => {
  it('counts today fully, a week half, two weeks a quarter', () => {
    expect(decay(0)).toBe(1);
    expect(decay(7)).toBeCloseTo(0.5, 10);
    expect(decay(14)).toBeCloseTo(0.25, 10);
    expect(decay(3.5)).toBeCloseTo(Math.SQRT1_2, 10);
  });

  it('a month ago counts very little; the future counts fully', () => {
    expect(decay(30)).toBeLessThan(0.06);
    expect(decay(120)).toBeLessThan(0.0001);
    expect(decay(-2)).toBe(1);
  });
});

describe('collectSignals (§12.3 weights)', () => {
  it('a saved prayer point gives 3.0 per theme; unknown themes are ignored', () => {
    const s = collectSignals(
      {
      ...EMPTY,
      prayerPoints: [
        { themes: ['provision', 'work', 'nonsense', 'work'], createdAt: daysAgo(1), answeredAt: daysAgo(0) },
      ],
      },
      NOW,
    ); // prettier-ignore
    expect(sum(s, 'provision', 'prayerSaved')).toBe(3);
    expect(sum(s, 'work', 'prayerSaved')).toBe(3);
    expect(s.some((x) => (x.theme as string) === 'nonsense')).toBe(false);
  });

  it('answered → thanksgiving and praise 2.0 at the answer time', () => {
    const s = collectSignals(
      {
        ...EMPTY,
        prayerPoints: [
          { themes: [], createdAt: daysAgo(50), answeredAt: daysAgo(2) },
        ],
      },
      NOW,
    );
    const answered = s.filter((x) => x.source === 'prayerAnswered');
    expect(answered.map((x) => x.theme).sort()).toEqual([
      'praise',
      'thanksgiving',
    ]);
    expect(
      answered.every((x) => x.weight === SIGNAL_WEIGHTS.prayerAnswered),
    ).toBe(true);
    expect(answered[0].at).toEqual(daysAgo(2));
    expect(s.some((x) => x.source === 'prayerWaiting')).toBe(false);
  });

  it('still waiting → waiting, faith, hope 1.0, dated 30 days after it was saved', () => {
    const s = collectSignals(
      {
        ...EMPTY,
        prayerPoints: [
          { themes: [], createdAt: daysAgo(40), answeredAt: null },
        ],
      },
      NOW,
    );
    const waiting = s.filter((x) => x.source === 'prayerWaiting');
    expect(waiting.map((x) => x.theme).sort()).toEqual([
      'faith',
      'hope',
      'waiting',
    ]);
    expect(waiting[0].weight).toBe(1);
    expect(waiting[0].at).toEqual(daysAgo(10));
    const young = collectSignals(
      {
        ...EMPTY,
        prayerPoints: [
          { themes: [], createdAt: daysAgo(29), answeredAt: null },
        ],
      },
      NOW,
    );
    expect(young.some((x) => x.source === 'prayerWaiting')).toBe(false);
  });

  it('sermon watched → topic themes 1.5 with the topic as detail; no topic, nothing', () => {
    const s = collectSignals(
      {
        ...EMPTY,
        sermonsWatched: [
          { topic: 'FINANCE', watchedAt: daysAgo(1) },
          { topic: null, watchedAt: daysAgo(1) },
        ],
      },
      NOW,
    );
    expect(s).toHaveLength(2);
    expect(s.map((x) => x.theme).sort()).toEqual(['provision', 'work']);
    expect(s.every((x) => x.weight === 1.5 && x.detail === 'FINANCE')).toBe(
      true,
    );
  });

  it('reading → book themes 1.0 per book and day read', () => {
    const s = collectSignals(
      {
        ...EMPTY,
        chapterReads: [
          { book: 'PSA', firstReadAt: daysAgo(1), lastReadAt: daysAgo(1) },
          { book: 'PSA', firstReadAt: daysAgo(1), lastReadAt: daysAgo(1) },
          { book: 'PSA', firstReadAt: daysAgo(3), lastReadAt: daysAgo(1) },
          { book: 'PRO', firstReadAt: daysAgo(2), lastReadAt: daysAgo(2) },
        ],
      },
      NOW,
    );
    // psalms read on two days, proverbs on one
    expect(sum(s, 'comfort')).toBe(2);
    expect(sum(s, 'wisdom')).toBe(1);
    expect(s.find((x) => x.theme === 'comfort')?.detail).toBe('PSA');
  });

  it('challenges and onboarding tracks never decay; feedback weights', () => {
    const s = collectSignals(
      {
      ...EMPTY,
      challenges: ['prayer-21', 'thanks-40', 'unknown'],
      tracks: ['BIBLE'],
      feedback: [
        { kind: 'SPOKE_TO_ME', createdAt: daysAgo(0), themes: ['peace'] },
        { kind: 'SAVED', createdAt: daysAgo(0), themes: ['joy'] },
        { kind: 'SHARED', createdAt: daysAgo(0), themes: ['love'] },
        { kind: 'SKIPPED', createdAt: daysAgo(0), themes: ['grief'] },
      ],
      },
      NOW,
    );
    expect(sum(s, 'strength', 'challenge')).toBe(1);
    expect(sum(s, 'thanksgiving', 'challenge')).toBe(1);
    expect(sum(s, 'wisdom', 'onboarding')).toBe(0.5);
    expect(s.filter((x) => x.source === 'challenge' || x.source === 'onboarding').every((x) => x.at === null)).toBe(true);
    expect(sum(s, 'peace')).toBe(2);
    expect(sum(s, 'joy')).toBe(1);
    expect(sum(s, 'love')).toBe(1);
    expect(sum(s, 'grief')).toBe(-0.5);
  }); // prettier-ignore
});

describe('buildProfile', () => {
  it('decays by age and scales the top theme to 1.0', () => {
    const p = buildProfile(
      [
        {
          theme: 'provision',
          weight: 3,
          at: daysAgo(0),
          source: 'prayerSaved',
        },
        { theme: 'healing', weight: 3, at: daysAgo(7), source: 'prayerSaved' },
        { theme: 'peace', weight: 0.5, at: null, source: 'onboarding' },
      ],
      NOW,
    );
    expect(p.scores.provision).toBe(1);
    expect(p.scores.healing).toBeCloseTo(0.5, 10);
    expect(p.scores.peace).toBeCloseTo(0.5 / 3, 10);
  });

  it('a week-old prayer weighs as much as two fresh reading days', () => {
    const p = buildProfile(
      [
        { theme: 'healing', weight: 3, at: daysAgo(7), source: 'prayerSaved' },
        { theme: 'wisdom', weight: 1, at: daysAgo(0), source: 'reading' },
        { theme: 'wisdom', weight: 1, at: daysAgo(0), source: 'reading' },
      ],
      NOW,
    );
    expect(p.scores.wisdom).toBe(1);
    expect(p.scores.healing).toBeCloseTo(0.75, 10);
  });

  it('a theme pushed below zero by skips is left out', () => {
    const p = buildProfile(
      [
        { theme: 'grief', weight: -0.5, at: daysAgo(0), source: 'feedback' },
        { theme: 'joy', weight: 1, at: daysAgo(0), source: 'feedback' },
      ],
      NOW,
    );
    expect(p.scores).toEqual({ joy: 1 });
  });

  it('no signals → an empty profile', () => {
    expect(buildProfile([], NOW).scores).toEqual({});
    expect(
      buildProfile(
        [{ theme: 'joy', weight: -1, at: null, source: 'feedback' }],
        NOW,
      ).scores,
    ).toEqual({});
  });

  it('topSource names the biggest source of a theme, with its detail', () => {
    const p = buildProfile(
      [
        { theme: 'faith', weight: 1.5, at: daysAgo(0), source: 'sermon', detail: 'FAITH' },
        { theme: 'faith', weight: 1, at: daysAgo(0), source: 'reading', detail: 'JAS' },
        { theme: 'faith', weight: 1, at: daysAgo(0), source: 'reading', detail: 'JAS' },
        { theme: 'hope', weight: 3, at: daysAgo(0), source: 'prayerSaved' },
      ],
      NOW,
    ); // prettier-ignore
    expect(topSource(p, 'faith')).toEqual({ source: 'reading', detail: 'JAS' });
    expect(topSource(p, 'hope')).toEqual({ source: 'prayerSaved' });
    expect(topSource(p, 'joy')).toBeNull();
  });
});

import { addDays } from '../../common/utils/dates';
import {
  pickFromTop,
  pickSeed,
  rankVerses,
  seededUnit,
  SHARED_SEASON_MIN,
  sharedListPick,
  topVerses,
} from './picker';
import type { ScoreContext, VerseScore } from './scorer';

const DATE = '2026-06-16';

const score = (verseId: string, total: number): VerseScore => ({
  verseId,
  total,
  terms: { themes: total, reading: 0, season: 0, moment: 0, repeat: 0 },
  bestThemes: [],
});

const verses = (n: number, seasons: string[] = []) =>
  Array.from({ length: n }, (_, i) => ({
    id: `PSA.${i + 1}.1`,
    book: 'PSA',
    themes: [] as string[],
    seasons,
  }));

describe('seeded pick', () => {
  const ranked = [
    score('a', 3),
    score('b', 2.5),
    score('c', 2),
    score('d', 1.5),
    score('e', 1),
    score('f', 0.9),
    score('g', 0.1),
  ];

  it('the same user and day always get the same verse', () => {
    const seed = pickSeed('user-1', DATE);
    const first = pickFromTop(ranked, seed);
    for (let i = 0; i < 20; i++) expect(pickFromTop(ranked, seed)).toBe(first);
    expect(seededUnit(seed)).toBe(seededUnit(pickSeed('user-1', DATE)));
  });

  it('only the top 5 can be picked, and different days give different picks', () => {
    const picked = new Map<string, number>();
    for (let d = 0; d < 2000; d++) {
      const id = pickFromTop(
        ranked,
        pickSeed('user-1', addDays(DATE, d)),
      )!.verseId;
      picked.set(id, (picked.get(id) ?? 0) + 1);
    }
    expect([...picked.keys()].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    // weighted: 3 / 10 for the best, 1 / 10 for the fifth (± a few percent)
    expect(picked.get('a')! / 2000).toBeGreaterThan(0.25);
    expect(picked.get('a')! / 2000).toBeLessThan(0.35);
    expect(picked.get('e')! / 2000).toBeLessThan(0.14);
  });

  it('different users on the same day can differ', () => {
    const ids = new Set(
      Array.from(
        { length: 50 },
        (_, i) => pickFromTop(ranked, pickSeed(`u${i}`, DATE))!.verseId,
      ),
    );
    expect(ids.size).toBeGreaterThan(1);
  });

  it('only positive scores are drawn; with none, the best one; nothing ranked → null', () => {
    const mixed = [score('p', 1), score('z', 0), score('n', -1)];
    for (let d = 0; d < 50; d++) {
      expect(pickFromTop(mixed, `s${d}`)!.verseId).toBe('p');
    }
    const neg = [score('x', -1), score('y', -2)];
    expect(pickFromTop(neg, 's')!.verseId).toBe('x');
    expect(pickFromTop([], 's')).toBeNull();
  });

  it('seededUnit is in [0, 1)', () => {
    for (let i = 0; i < 500; i++) {
      const u = seededUnit(`seed-${i}`);
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
    }
  });

  it('rankVerses sorts by score, ties by id', () => {
    const ctx: ScoreContext = {
      date: DATE,
      profile: { scores: { joy: 1, peace: 0.5 }, parts: {} },
      readingBook: null,
      season: null,
      moment: null,
      lastShown: new Map(),
    };
    const ranked = rankVerses(
      [
        { id: 'C', book: 'PSA', themes: ['peace'], seasons: [] },
        { id: 'B', book: 'PSA', themes: ['joy'], seasons: [] },
        { id: 'A', book: 'PSA', themes: ['peace'], seasons: [] },
      ],
      ctx,
    );
    expect(ranked.map((r) => r.verseId)).toEqual(['B', 'A', 'C']);
  });
});

describe('shared list', () => {
  it('is the same verse for everyone on a day', () => {
    const lib = verses(30);
    const a = sharedListPick(lib, DATE, null);
    expect(sharedListPick([...lib].reverse(), DATE, null)).toBe(a);
  });

  it('walks the whole library before repeating', () => {
    const lib = verses(30);
    const seen = new Set<string>();
    for (let d = 0; d < 30; d++)
      seen.add(sharedListPick(lib, addDays(DATE, d), null)!.id);
    expect(seen.size).toBe(30);
    expect(sharedListPick(lib, addDays(DATE, 30), null)).toBe(
      sharedListPick(lib, DATE, null),
    );
  });

  it('uses the season’s verses when there are enough of them', () => {
    const lib = [
      ...verses(30),
      ...verses(SHARED_SEASON_MIN, ['advent']).map((v) => ({
        ...v,
        id: `ISA.${v.id}`,
      })),
    ];
    for (let d = 0; d < 20; d++) {
      expect(
        sharedListPick(lib, addDays(DATE, d), 'advent')!.seasons,
      ).toContain('advent');
    }
    const few = [
      ...verses(30),
      { id: 'LUK.2.11', book: 'LUK', themes: [], seasons: ['advent'] },
    ];
    const picks = new Set(
      Array.from(
        { length: 31 },
        (_, d) => sharedListPick(few, addDays(DATE, d), 'advent')!.id,
      ),
    );
    expect(picks.size).toBe(31);
  });

  it('nothing approved → null', () => {
    expect(sharedListPick([], DATE, null)).toBeNull();
  });
});

describe('topVerses (block 6.4: top 5 without a full sort)', () => {
  const THEMES = ['joy', 'peace', 'hope', 'healing', 'wisdom', 'comfort'];
  const BOOKS = ['PSA', 'JHN', 'ISA', 'ROM'];
  // a small seeded generator so the cases are the same every run
  const rng = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };

  it('is the first n of rankVerses on 200 random libraries and profiles', () => {
    for (let run = 0; run < 200; run++) {
      const r = rng(run + 1);
      const size = Math.floor(r() * 400);
      const lib = Array.from({ length: size }, (_, i) => ({
        id: `V${Math.floor(r() * 1000)}.${i}`,
        book: BOOKS[Math.floor(r() * BOOKS.length)],
        themes: THEMES.filter(() => r() < 0.3),
        seasons: r() < 0.1 ? ['advent'] : [],
      }));
      const scores: Record<string, number> = {};
      for (const t of THEMES)
        if (r() < 0.5) scores[t] = Math.round(r() * 4) / 2;
      const ctx: ScoreContext = {
        date: DATE,
        profile: { scores, parts: {} },
        readingBook: r() < 0.5 ? 'PSA' : null,
        season: null,
        moment: null,
        lastShown: new Map(),
      };
      for (const n of [1, 5, 7]) {
        expect(topVerses(lib, ctx, n)).toEqual(
          rankVerses(lib, ctx).slice(0, n),
        );
      }
    }
  });

  it('handles an empty library and n = 0', () => {
    const ctx: ScoreContext = {
      date: DATE,
      profile: { scores: {}, parts: {} },
      readingBook: null,
      season: null,
      moment: null,
      lastShown: new Map(),
    };
    expect(topVerses([], ctx)).toEqual([]);
    expect(topVerses(verses(3), ctx, 0)).toEqual([]);
  });
});

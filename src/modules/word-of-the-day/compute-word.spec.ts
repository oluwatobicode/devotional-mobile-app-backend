import { addDays } from '../../common/utils/dates';
import { computeWord, MIN_ACTIVE_DAYS, type WordInput } from './compute-word';
import { sharedListPick } from './picker';

const NOW = new Date('2026-06-16T01:00:00Z');
const DATE = '2026-06-16';
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const LIBRARY = [
  { id: 'PHP.4.6-7', book: 'PHP', themes: ['anxiety', 'peace'], seasons: [] },
  { id: 'PHP.4.19', book: 'PHP', themes: ['provision'], seasons: [] },
  {
    id: 'PSA.23.1',
    book: 'PSA',
    themes: ['provision', 'comfort'],
    seasons: [],
  },
  {
    id: 'ISA.40.31',
    book: 'ISA',
    themes: ['waiting', 'strength'],
    seasons: [],
  },
  {
    id: 'LAM.3.22-23',
    book: 'LAM',
    themes: ['restoration', 'hope'],
    seasons: [],
  },
  { id: 'JHN.14.27', book: 'JHN', themes: ['peace'], seasons: [] },
  { id: 'PRO.3.5-6', book: 'PRO', themes: ['guidance', 'wisdom'], seasons: [] },
  { id: 'ROM.8.28', book: 'ROM', themes: ['purpose', 'hope'], seasons: [] },
];

const input = (over: Partial<WordInput> = {}): WordInput => ({
  userId: 'user-1',
  date: DATE,
  today: DATE,
  now: NOW,
  optedIn: true,
  activeDayCount: MIN_ACTIVE_DAYS,
  verses: LIBRARY,
  profile: {
    tracks: [],
    prayerPoints: [
      {
        themes: ['provision', 'work'],
        createdAt: daysAgo(1),
        answeredAt: null,
      },
    ],
    sermonsWatched: [],
    chapterReads: [],
    challenges: [],
    feedback: [],
  },
  readingBook: null,
  progress: { done: {}, plan: ['BIBLE', 'PRAYER'], graceUsed: [] },
  activeDays: new Set(),
  recentWords: [],
  ...over,
});

describe('computeWord', () => {
  it('opted in with history → a personal pick with a reason', () => {
    const word = computeWord(input())!;
    expect(word.source).toBe('PERSONAL');
    expect(['PHP.4.19', 'PSA.23.1']).toContain(word.verseId);
    expect(word.reason).toBe(
      "Because you've been praying about God's provision this week.",
    );
    expect(word.profile?.scores.provision).toBe(1);
    expect(word.signals).toMatchObject({
      reason: { kind: 'prayer', theme: 'provision' },
    });
  });

  it('asking twice on the same day gives the same verse and reason', () => {
    const a = computeWord(input());
    const b = computeWord(input());
    expect(b).toEqual(a);
  });

  it('opted out → the shared list, no reason, no profile', () => {
    const word = computeWord(input({ optedIn: false }))!;
    expect(word).toMatchObject({
      source: 'SHARED_LIST',
      reason: null,
      profile: null,
    });
    expect(word.verseId).toBe(sharedListPick(LIBRARY, DATE, null)!.id);
    expect(word.signals).toEqual({ shared: 'optedOut', season: null });
  });

  it('fewer than 3 active days → the shared list', () => {
    const word = computeWord(input({ activeDayCount: 2 }))!;
    expect(word).toMatchObject({ source: 'SHARED_LIST', reason: null });
    expect(word.signals).toMatchObject({ shared: 'newUser' });
    // the same verse an opted-out user gets that day
    expect(word.verseId).toBe(computeWord(input({ optedIn: false }))!.verseId);
  });

  it('no signal at all → the shared list', () => {
    const word = computeWord(
      input({
        profile: {
          tracks: [],
          prayerPoints: [],
          sermonsWatched: [],
          chapterReads: [],
          challenges: [],
          feedback: [],
        },
      }),
    )!;
    expect(word).toMatchObject({ source: 'SHARED_LIST', reason: null });
    expect(word.signals).toMatchObject({ shared: 'noSignals' });
  });

  it('the repeat penalty moves the pick off a verse shown last week', () => {
    const only = [
      LIBRARY[1],
      { id: 'COL.3.23', book: 'COL', themes: ['work'], seasons: [] },
    ];
    const fresh = computeWord(input({ verses: only }))!;
    expect(['PHP.4.19', 'COL.3.23']).toContain(fresh.verseId);
    const repeat = computeWord(
      input({
        verses: only,
        recentWords: [{ verseId: 'PHP.4.19', localDate: addDays(DATE, -7) }],
      }),
    )!;
    expect(repeat.verseId).toBe('COL.3.23');
    const both = computeWord(
      input({
        verses: only,
        recentWords: [
          { verseId: 'PHP.4.19', localDate: addDays(DATE, -7) },
          { verseId: 'COL.3.23', localDate: addDays(DATE, -150) },
          { verseId: 'PHP.4.19', localDate: addDays(DATE, -100) },
        ],
      }),
    )!;
    // last week (−2) weighs more than five months ago (−1): COL keeps a reason
    expect(both.verseId).toBe('COL.3.23');
    expect(both.reason).toBe(
      "Because you've been praying about your work this week.",
    );
  });

  it('nothing approved → null', () => {
    expect(computeWord(input({ verses: [] }))).toBeNull();
    expect(computeWord(input({ verses: [], optedIn: false }))).toBeNull();
  });
});

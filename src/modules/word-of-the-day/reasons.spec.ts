import type { SermonTopic } from '../../generated/prisma/client';
import { THEME_IDS, type Theme } from '../../types/themes';
import { BOOK_NAME_BY_ID } from '../sync/verse-refs';
import { computeWord, type WordInput } from './compute-word';
import { type ReasonFacts, reasonFacts, reasonText } from './reasons';
import type { VerseScore } from './scorer';
import { buildProfile } from './theme-profile';
import { classifyThemes } from './theme-classifier';
import {
  SEASON_LABELS,
  type Season,
  SERMON_TOPIC_LABELS,
} from './theme-sources';

const NOW = new Date('2026-06-16T01:00:00Z');
const DATE = '2026-06-16';
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

// every reason the templates can make
function allReasons(): Set<string> {
  const out = new Set<string>();
  const books = [...BOOK_NAME_BY_ID.keys()];
  const facts: ReasonFacts[] = [{ kind: 'answered' }, { kind: 'missedDay' }];
  for (const theme of THEME_IDS) {
    facts.push({ kind: 'prayer', theme }, { kind: 'theme', theme });
    for (const book of books) facts.push({ kind: 'readingTheme', book, theme });
  }
  for (const book of books) {
    facts.push({ kind: 'reading', book }, { kind: 'readingSection', book });
  }
  for (const topic of Object.keys(SERMON_TOPIC_LABELS) as SermonTopic[]) {
    facts.push({ kind: 'sermon', topic });
  }
  for (const season of Object.keys(SEASON_LABELS) as Season[]) {
    facts.push({ kind: 'season', season });
  }
  for (const days of [7, 30, 100]) facts.push({ kind: 'milestone', days });
  for (const f of facts) out.add(reasonText(f));
  return out;
}

describe('reason templates (§12.7)', () => {
  it('fills each template with labels, books, topics, numbers and seasons only', () => {
    expect(reasonText({ kind: 'prayer', theme: 'provision' })).toBe(
      "Because you've been praying about God's provision this week.",
    );
    expect(reasonText({ kind: 'reading', book: 'PSA' })).toBe(
      "You're reading through Psalms. Here's a word from it.",
    );
    expect(reasonText({ kind: 'sermon', topic: 'FINANCE' })).toBe(
      "Picking up from finances, this week's sermon theme.",
    );
    expect(reasonText({ kind: 'missedDay' })).toBe('A fresh start for today.');
    expect(reasonText({ kind: 'milestone', days: 30 })).toBe(
      "30 days with God. Here's a word to celebrate.",
    );
    expect(reasonText({ kind: 'answered' })).toBe(
      'God answered. A word of thanks for today.',
    );
    expect(reasonText({ kind: 'season', season: 'new-year' })).toBe(
      'A word for the new year.',
    );
    expect(
      reasonText({ kind: 'readingTheme', book: '1CO', theme: 'love' }),
    ).toBe("From your reading in 1 Corinthians, a word on God's love.");
    expect(reasonText({ kind: 'theme', theme: 'work' })).toBe(
      'A word on your work for today.',
    );
  });

  it('never has a placeholder or "undefined" left in it', () => {
    for (const r of allReasons()) {
      expect(r).not.toMatch(/undefined|null|\{|\}/);
    }
  });
});

describe('reasonFacts picks the biggest signal', () => {
  const winner = (
    terms: Partial<VerseScore['terms']>,
    bestThemes: Theme[] = [],
  ): VerseScore => ({
    verseId: 'X',
    total: 0,
    terms: { themes: 0, reading: 0, season: 0, moment: 0, repeat: 0, ...terms },
    bestThemes,
  });
  const profile = buildProfile(
    [
      { theme: 'provision', weight: 3, at: daysAgo(0), source: 'prayerSaved' },
      {
        theme: 'faith',
        weight: 1.5,
        at: daysAgo(0),
        source: 'sermon',
        detail: 'FAITH',
      },
      {
        theme: 'wisdom',
        weight: 1,
        at: daysAgo(0),
        source: 'reading',
        detail: 'PRO',
      },
      {
        theme: 'thanksgiving',
        weight: 2,
        at: daysAgo(0),
        source: 'prayerAnswered',
      },
      { theme: 'peace', weight: 0.5, at: null, source: 'onboarding' },
    ],
    NOW,
  );
  const ctx = { profile, moment: null, season: null, readingBook: null };

  it('theme term → the theme’s own biggest source', () => {
    expect(reasonFacts(winner({ themes: 1 }, ['provision']), ctx)).toEqual({
      kind: 'prayer',
      theme: 'provision',
    });
    expect(reasonFacts(winner({ themes: 1 }, ['faith']), ctx)).toEqual({
      kind: 'sermon',
      topic: 'FAITH',
    });
    expect(reasonFacts(winner({ themes: 1 }, ['wisdom']), ctx)).toEqual({
      kind: 'readingTheme',
      book: 'PRO',
      theme: 'wisdom',
    });
    expect(reasonFacts(winner({ themes: 1 }, ['thanksgiving']), ctx)).toEqual({
      kind: 'answered',
    });
    expect(reasonFacts(winner({ themes: 1 }, ['peace']), ctx)).toEqual({
      kind: 'theme',
      theme: 'peace',
    });
  });

  it('reading, moment and season terms', () => {
    expect(
      reasonFacts(winner({ themes: 0.2, reading: 1 }, ['peace']), {
        ...ctx,
        readingBook: 'PHP',
      }),
    ).toEqual({ kind: 'reading', book: 'PHP' });
    expect(
      reasonFacts(winner({ reading: 0.5 }), { ...ctx, readingBook: 'PHP' }),
    ).toEqual({ kind: 'readingSection', book: 'PHP' });
    expect(
      reasonFacts(winner({ themes: 0.5, moment: 1 }, ['peace']), {
        ...ctx,
        moment: { kind: 'missedYesterday' },
      }),
    ).toEqual({ kind: 'missedDay' });
    expect(
      reasonFacts(winner({ moment: 1 }), {
        ...ctx,
        moment: { kind: 'milestone', days: 7 },
      }),
    ).toEqual({ kind: 'milestone', days: 7 });
    expect(
      reasonFacts(winner({ moment: 1 }), {
        ...ctx,
        moment: { kind: 'waitingPrayer' },
      }),
    ).toEqual({ kind: 'prayer', theme: 'waiting' });
    expect(
      reasonFacts(winner({ season: 1 }), { ...ctx, season: 'easter' }),
    ).toEqual({ kind: 'season', season: 'easter' });
  });

  it('nothing positive → null (the caller uses the shared list)', () => {
    expect(reasonFacts(winner({ repeat: 1 }), ctx)).toBeNull();
  });
});

describe('reasons never contain private text (adversarial)', () => {
  // prayers full of theme keywords and private details
  const PRAYERS = [
    'Lord, provide £400 for my rent at Flat 4B before Mr Okafor evicts us. I need provision and work.',
    'Heal my mum from stage 3 cancer at LUTH; chemo on Friday. Give me peace and strength.',
    'Restore my marriage to Tunde, the divorce papers came. Help me forgive him for the affair.',
    'My son Daniel is anxious about his WAEC exams; give him wisdom and courage.',
    'Father, I am grieving my baby we lost in March. Comfort us, I miss her so much.',
    'Protect me at Zenith Bank where my manager Kemi keeps threatening my job.',
    'Thank you God for answering about the visa interview at the embassy!',
    'Guide me about whether to marry Chidi; I am waiting on You for an answer.',
  ];
  const SECRETS = [
    '400', 'rent', 'flat', 'okafor', 'evicts', 'mum', 'cancer', 'luth', 'chemo', 'friday',
    'tunde', 'divorce', 'papers', 'affair', 'son', 'daniel', 'waec', 'exams', 'baby', 'march',
    'zenith', 'bank', 'manager', 'kemi', 'visa', 'embassy', 'chidi', 'marry', 'mother', 'miss',
  ]; // prettier-ignore

  const LIBRARY = THEME_IDS.flatMap((theme, i) => [
    { id: `PSA.${i + 1}.1`, book: 'PSA', themes: [theme], seasons: [] as string[] },
    { id: `ISA.${i + 1}.1`, book: 'ISA', themes: [theme, THEME_IDS[(i + 5) % THEME_IDS.length]], seasons: ['advent'] },
    { id: `JHN.${i + 1}.1`, book: 'JHN', themes: [THEME_IDS[(i + 11) % THEME_IDS.length]], seasons: ['easter'] },
  ]); // prettier-ignore

  const reasons = allReasons();

  it('the prayers really do hit themes (so the test means something)', () => {
    for (const p of PRAYERS)
      expect(classifyThemes(p).length).toBeGreaterThan(0);
  });

  it('every reason is a template, with none of the prayers’ words', () => {
    let personal = 0;
    for (let u = 0; u < 40; u++) {
      for (const [i, text] of PRAYERS.entries()) {
        const input: WordInput = {
          userId: `user-${u}-${i}`,
          date: DATE,
          today: DATE,
          now: NOW,
          optedIn: true,
          activeDayCount: 3,
          verses: LIBRARY,
          profile: {
            tracks: ['PRAYER'],
            prayerPoints: PRAYERS.slice(0, i + 1).map((t, k) => ({
              themes: classifyThemes(t),
              createdAt: daysAgo(k * 9),
              answeredAt: k === 6 ? daysAgo(1) : null,
            })),
            sermonsWatched: [{ topic: 'FAMILY', watchedAt: daysAgo(u % 10) }],
            chapterReads: [
              { book: 'PSA', firstReadAt: daysAgo(2), lastReadAt: daysAgo(1) },
            ],
            challenges: u % 2 ? ['thanks-40'] : [],
            feedback: [],
          },
          readingBook: u % 3 ? 'PSA' : null,
          progress: { done: {}, plan: ['PRAYER'], graceUsed: [] },
          activeDays: new Set(),
          recentWords: [],
        };
        const word = computeWord(input)!;
        expect(text).toBeTruthy();
        const blob =
          `${word.reason ?? ''} ${JSON.stringify(word.signals)}`.toLowerCase();
        for (const secret of SECRETS) {
          expect(blob).not.toMatch(new RegExp(`\\b${secret}\\b`));
        }
        if (word.reason) {
          personal++;
          expect(reasons.has(word.reason)).toBe(true);
        }
      }
    }
    expect(personal).toBeGreaterThan(100);
  });
});

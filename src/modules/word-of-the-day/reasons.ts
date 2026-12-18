import type { SermonTopic } from '../../generated/prisma/client';
import { type Theme, THEME_LABELS } from '../../types/themes';
import { type Moment, type VerseScore, weighted } from './scorer';
import { type ThemeProfile, topSource } from './theme-profile';
import {
  bookName,
  type Season,
  SEASON_LABELS,
  SERMON_TOPIC_LABELS,
} from './theme-sources';

// reason line (backend.md §12.7): templates filled only with safe facts

// what a reason is made of; never free text
export type ReasonFacts =
  | { kind: 'prayer'; theme: Theme }
  | { kind: 'answered' }
  | { kind: 'sermon'; topic: SermonTopic }
  | { kind: 'readingTheme'; book: string; theme: Theme }
  | { kind: 'theme'; theme: Theme }
  | { kind: 'reading'; book: string }
  | { kind: 'readingSection'; book: string }
  | { kind: 'missedDay' }
  | { kind: 'milestone'; days: number }
  | { kind: 'season'; season: Season };

// the template for each kind
export function reasonText(facts: ReasonFacts): string {
  switch (facts.kind) {
    case 'prayer':
      return `Because you've been praying about ${THEME_LABELS[facts.theme]} this week.`;
    case 'answered':
      return 'God answered. A word of thanks for today.';
    case 'sermon':
      return `Picking up from ${SERMON_TOPIC_LABELS[facts.topic]}, this week's sermon theme.`;
    case 'readingTheme':
      return `From your reading in ${bookName(facts.book)}, a word on ${THEME_LABELS[facts.theme]}.`;
    case 'theme':
      return `A word on ${THEME_LABELS[facts.theme]} for today.`;
    case 'reading':
      return `You're reading through ${bookName(facts.book)}. Here's a word from it.`;
    case 'readingSection':
      return `You're reading through ${bookName(facts.book)}. Here's a word from close by.`;
    case 'missedDay':
      return 'A fresh start for today.';
    case 'milestone':
      return `${facts.days} days with God. Here's a word to celebrate.`;
    case 'season':
      return `A word for ${SEASON_LABELS[facts.season]}.`;
  }
}

export interface ReasonContext {
  profile: ThemeProfile;
  moment: Moment | null;
  season: Season | null;
  readingBook: string | null;
}

// which signal added the most to the winner, as facts; null when nothing positive did
export function reasonFacts(
  winner: VerseScore,
  ctx: ReasonContext,
): ReasonFacts | null {
  const w = weighted(winner.terms);
  const order = [
    ['themes', w.themes],
    ['reading', w.reading],
    ['moment', w.moment],
    ['season', w.season],
  ] as const;
  let best: (typeof order)[number] | null = null;
  for (const entry of order) {
    if (entry[1] > 0 && (!best || entry[1] > best[1])) best = entry;
  }
  if (!best) return null;

  switch (best[0]) {
    case 'themes':
      return themeFacts(winner.bestThemes[0], ctx.profile);
    case 'reading':
      if (!ctx.readingBook || !bookName(ctx.readingBook)) return null;
      return {
        kind: winner.terms.reading >= 1 ? 'reading' : 'readingSection',
        book: ctx.readingBook,
      };
    case 'moment':
      return momentFacts(ctx.moment!);
    case 'season':
      return { kind: 'season', season: ctx.season! };
  }
}

function momentFacts(moment: Moment): ReasonFacts {
  switch (moment.kind) {
    case 'missedYesterday':
      return { kind: 'missedDay' };
    case 'milestone':
      return { kind: 'milestone', days: moment.days };
    case 'answeredPrayer':
      return { kind: 'answered' };
    case 'waitingPrayer':
      return { kind: 'prayer', theme: 'waiting' };
  }
}

// the theme's biggest source picks the template
function themeFacts(theme: Theme, profile: ThemeProfile): ReasonFacts {
  const top = topSource(profile, theme);
  switch (top?.source) {
    case 'prayerSaved':
    case 'prayerWaiting':
      return { kind: 'prayer', theme };
    case 'prayerAnswered':
      return { kind: 'answered' };
    case 'sermon':
      if (top.detail && top.detail in SERMON_TOPIC_LABELS) {
        return { kind: 'sermon', topic: top.detail as SermonTopic };
      }
      return { kind: 'theme', theme };
    case 'reading':
      if (top.detail && bookName(top.detail)) {
        return { kind: 'readingTheme', book: top.detail, theme };
      }
      return { kind: 'theme', theme };
    default:
      return { kind: 'theme', theme };
  }
}

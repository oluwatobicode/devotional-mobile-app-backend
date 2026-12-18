import type { LocalDate } from '../../common/utils/dates';
import type { StreakProgress } from '../sync/streak';
import { pickFromTop, pickSeed, rankVerses, sharedListPick } from './picker';
import { reasonFacts, reasonText } from './reasons';
import { detectMoment, type ScorableVerse, weighted } from './scorer';
import {
  buildProfile,
  collectSignals,
  type ProfileInput,
  type ThemeProfile,
} from './theme-profile';
import { seasonOf } from './theme-sources';

// one user's word for one day, from loaded rows (no database here)

// fewer local days with any tick than this → shared list
export const MIN_ACTIVE_DAYS = 3;

export type SharedWhy = 'optedOut' | 'newUser' | 'noSignals';

export interface WordInput {
  userId: string;
  date: LocalDate;
  today: LocalDate;
  now: Date;
  optedIn: boolean;
  // distinct local days with any tick (counted up to MIN_ACTIVE_DAYS)
  activeDayCount: number;
  // approved verses only
  verses: readonly ScorableVerse[];
  profile: ProfileInput;
  readingBook: string | null;
  progress: StreakProgress;
  activeDays: ReadonlySet<LocalDate>;
  // the user's earlier words (any source), for the repeat penalty
  recentWords: readonly { verseId: string; localDate: LocalDate }[];
}

export interface WordChoice {
  verseId: string;
  source: 'PERSONAL' | 'SHARED_LIST';
  reason: string | null;
  // what made it win, for tuning; ids, numbers and labels only
  signals: Record<string, unknown>;
  // set for personal picks: the profile to store
  profile: ThemeProfile | null;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

// null only when there is no approved verse at all
export function computeWord(input: WordInput): WordChoice | null {
  if (!input.verses.length) return null;
  const season = seasonOf(input.date);
  const shared = (why: SharedWhy, profile: ThemeProfile | null): WordChoice => {
    const verse = sharedListPick(input.verses, input.date, season)!;
    return {
      verseId: verse.id,
      source: 'SHARED_LIST',
      reason: null,
      signals: { shared: why, season },
      profile,
    };
  };
  if (!input.optedIn) return shared('optedOut', null);
  if (input.activeDayCount < MIN_ACTIVE_DAYS) return shared('newUser', null);

  const profile = buildProfile(
    collectSignals(input.profile, input.now),
    input.now,
  );
  const moment = detectMoment({
    date: input.date,
    today: input.today,
    now: input.now,
    progress: input.progress,
    activeDays: input.activeDays,
    prayerPoints: input.profile.prayerPoints,
  });
  const lastShown = new Map<string, LocalDate>();
  for (const w of input.recentWords) {
    if (w.localDate >= input.date) continue;
    const prev = lastShown.get(w.verseId);
    if (!prev || w.localDate > prev) lastShown.set(w.verseId, w.localDate);
  }
  const ctx = {
    date: input.date,
    profile,
    readingBook: input.readingBook,
    season,
    moment,
    lastShown,
  };
  const ranked = rankVerses(input.verses, ctx);
  const winner = pickFromTop(ranked, pickSeed(input.userId, input.date))!;
  const facts = reasonFacts(winner, ctx);
  if (!facts) return shared('noSignals', profile);

  const top = Object.entries(profile.scores)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([theme, score]) => ({ theme, score: round(score) }));
  const w = weighted(winner.terms);
  return {
    verseId: winner.verseId,
    source: 'PERSONAL',
    reason: reasonText(facts),
    signals: {
      reason: facts,
      terms: {
        themes: round(w.themes),
        reading: round(w.reading),
        season: round(w.season),
        moment: round(w.moment),
        repeat: round(w.repeat),
      },
      total: round(winner.total),
      bestThemes: winner.bestThemes,
      moment,
      season,
      readingBook: input.readingBook,
      profileTop: top,
      top5: ranked
        .slice(0, 5)
        .map((s) => ({ id: s.verseId, score: round(s.total) })),
    },
    profile,
  };
}

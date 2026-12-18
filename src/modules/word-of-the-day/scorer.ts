import { addDays, daysBetween, type LocalDate } from '../../common/utils/dates';
import { isTheme, type Theme } from '../../types/themes';
import { isCovered, type StreakProgress } from '../sync/streak';
import type { ThemeProfile } from './theme-profile';
import { WAITING_AFTER_DAYS } from './theme-profile';
import { type Season, sectionOf } from './theme-sources';

// verse scoring (backend.md §12.5)

export const SCORE_WEIGHTS = {
  themes: 1.0,
  reading: 0.6,
  season: 0.4,
  moment: 0.8,
  repeat: 2.0,
} as const;

// only the verse's best 2 themes count, so long theme lists don't win
export const BEST_THEMES = 2;
// shown in the last 90 days → full penalty; last 180 → half
export const REPEAT_FULL_DAYS = 90;
export const REPEAT_HALF_DAYS = 180;
// streak days that are milestones
export const MILESTONES = [7, 30, 100] as const;
// an answered prayer this recent is a moment
export const ANSWERED_MOMENT_DAYS = 3;

export type Moment =
  | { kind: 'missedYesterday' }
  | { kind: 'milestone'; days: number }
  | { kind: 'answeredPrayer' }
  | { kind: 'waitingPrayer' };

// themes each moment boosts
export const MOMENT_THEMES: Readonly<Record<Moment['kind'], readonly Theme[]>> =
  {
    missedYesterday: ['restoration', 'hope', 'strength'],
    milestone: ['joy', 'praise'],
    answeredPrayer: ['thanksgiving', 'praise'],
    waitingPrayer: ['waiting', 'faith'],
  };

export interface MomentInput {
  // the word's day and the user's today
  date: LocalDate;
  today: LocalDate;
  now: Date;
  // streak data (full days by plan, grace days)
  progress: StreakProgress;
  // local days with any tick
  activeDays: ReadonlySet<LocalDate>;
  prayerPoints: readonly { createdAt: Date; answeredAt: Date | null }[];
}

const DAY_MS = 86_400_000;

// streak of full or grace days ending on `day`
function streakEndingOn(progress: StreakProgress, day: LocalDate): number {
  let count = 0;
  while (isCovered(progress, day)) {
    count++;
    day = addDays(day, -1);
  }
  return count;
}

// the one moment that applies, in §12.5's order; day moments need yesterday to be over
export function detectMoment(input: MomentInput): Moment | null {
  const yesterday = addDays(input.date, -1);
  if (yesterday < input.today) {
    const graced = input.progress.graceUsed.includes(yesterday);
    if (!input.activeDays.has(yesterday) && !graced) {
      for (let i = 2; i <= 8; i++) {
        if (input.activeDays.has(addDays(input.date, -i))) {
          return { kind: 'missedYesterday' };
        }
      }
    }
    const streak = streakEndingOn(input.progress, yesterday);
    if ((MILESTONES as readonly number[]).includes(streak)) {
      return { kind: 'milestone', days: streak };
    }
  }
  const now = input.now.getTime();
  const answered = input.prayerPoints.some(
    (p) =>
      p.answeredAt &&
      p.answeredAt.getTime() <= now &&
      now - p.answeredAt.getTime() <= ANSWERED_MOMENT_DAYS * DAY_MS,
  );
  if (answered) return { kind: 'answeredPrayer' };
  const waiting = input.prayerPoints.some(
    (p) =>
      !p.answeredAt &&
      now - p.createdAt.getTime() >= WAITING_AFTER_DAYS * DAY_MS,
  );
  return waiting ? { kind: 'waitingPrayer' } : null;
}

export interface ScorableVerse {
  id: string;
  book: string;
  themes: readonly string[];
  seasons: readonly string[];
}

export interface ScoreContext {
  date: LocalDate;
  profile: ThemeProfile;
  // the book they're reading, if any
  readingBook: string | null;
  season: Season | null;
  moment: Moment | null;
  // verse id → the latest day it was the user's word (before `date`)
  lastShown: ReadonlyMap<string, LocalDate>;
}

// each term before its weight
export interface ScoreTerms {
  themes: number;
  reading: number;
  season: number;
  moment: number;
  repeat: number;
}

export interface VerseScore {
  verseId: string;
  total: number;
  terms: ScoreTerms;
  // the verse's themes that counted, best first
  bestThemes: Theme[];
}

// 1.0 in the book they're reading, 0.5 in the same section
export function readingBonus(book: string, readingBook: string | null): number {
  if (!readingBook) return 0;
  if (book === readingBook) return 1;
  const section = sectionOf(readingBook);
  return section && sectionOf(book) === section ? 0.5 : 0;
}

// 1.0 if shown in the last 90 days, 0.5 in the last 180
export function repeatPenalty(
  lastShown: LocalDate | undefined,
  date: LocalDate,
): number {
  if (!lastShown) return 0;
  const age = daysBetween(lastShown, date);
  if (age < 1) return 0;
  if (age <= REPEAT_FULL_DAYS) return 1;
  return age <= REPEAT_HALF_DAYS ? 0.5 : 0;
}

export function scoreVerse(
  verse: ScorableVerse,
  ctx: ScoreContext,
): VerseScore {
  const ranked = [...new Set(verse.themes.filter(isTheme))]
    .map((t) => [t, ctx.profile.scores[t] ?? 0] as const)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, BEST_THEMES);
  const terms: ScoreTerms = {
    themes: ranked.reduce((sum, [, v]) => sum + v, 0),
    reading: readingBonus(verse.book, ctx.readingBook),
    season: ctx.season && verse.seasons.includes(ctx.season) ? 1 : 0,
    moment:
      ctx.moment &&
      MOMENT_THEMES[ctx.moment.kind].some((t) => verse.themes.includes(t))
        ? 1
        : 0,
    repeat: repeatPenalty(ctx.lastShown.get(verse.id), ctx.date),
  };
  return {
    verseId: verse.id,
    total: weighted(terms).total,
    terms,
    bestThemes: ranked.map(([t]) => t),
  };
}

// each term times its weight, and the sum
export function weighted(terms: ScoreTerms): {
  themes: number;
  reading: number;
  season: number;
  moment: number;
  repeat: number;
  total: number;
} {
  const w = {
    themes: SCORE_WEIGHTS.themes * terms.themes,
    reading: SCORE_WEIGHTS.reading * terms.reading,
    season: SCORE_WEIGHTS.season * terms.season,
    moment: SCORE_WEIGHTS.moment * terms.moment,
    repeat: -SCORE_WEIGHTS.repeat * terms.repeat,
  };
  return {
    ...w,
    total: w.themes + w.reading + w.season + w.moment + w.repeat,
  };
}

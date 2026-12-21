import { createHash } from 'node:crypto';
import { daysSinceEpoch, type LocalDate } from '../../common/utils/dates';
import {
  type ScorableVerse,
  type ScoreContext,
  scoreVerse,
  type VerseScore,
} from './scorer';
import type { Season } from './theme-sources';

// seeded top-5 pick and the shared daily list (backend.md §12.6)

export const TOP_N = 5;
// a season's own verses are used for the shared list once there are this many
export const SHARED_SEASON_MIN = 7;

// a number in [0, 1) from the text; same text, same number
export function seededUnit(text: string): number {
  const digest = createHash('sha256').update(text).digest();
  return digest.readUInt32BE(0) / 2 ** 32;
}

// the seed for one user and day
export const pickSeed = (userId: string, date: LocalDate): string =>
  `${userId}:${date}`;

// best first; ties by id so the order never wobbles
export function compareScores(a: VerseScore, b: VerseScore): number {
  return (
    b.total - a.total ||
    (a.verseId < b.verseId ? -1 : a.verseId > b.verseId ? 1 : 0)
  );
}

// every verse scored, best first; ties by id so the order never wobbles
export function rankVerses(
  verses: readonly ScorableVerse[],
  ctx: ScoreContext,
): VerseScore[] {
  return verses.map((v) => scoreVerse(v, ctx)).sort(compareScores);
}

// the first n of rankVerses without sorting the whole library (one pass, small sorted list)
export function topVerses(
  verses: readonly ScorableVerse[],
  ctx: ScoreContext,
  n: number = TOP_N,
): VerseScore[] {
  const top: VerseScore[] = [];
  if (n <= 0) return top;
  for (const v of verses) {
    const score = scoreVerse(v, ctx);
    if (top.length === n && compareScores(score, top[n - 1]) >= 0) continue;
    let i = top.length;
    while (i > 0 && compareScores(score, top[i - 1]) < 0) i--;
    top.splice(i, 0, score);
    if (top.length > n) top.pop();
  }
  return top;
}

// weighted random choice from the top 5 (score = weight), seeded
export function pickFromTop(
  ranked: readonly VerseScore[],
  seed: string,
): VerseScore | null {
  if (!ranked.length) return null;
  // only positive scores are drawn; with none, the best one
  const positive = ranked.slice(0, TOP_N).filter((s) => s.total > 0);
  const top = positive.length ? positive : [ranked[0]];
  const weights = top.map((s) => (s.total > 0 ? s.total : 1));
  const sum = weights.reduce((a, b) => a + b, 0);
  let r = seededUnit(seed) * sum;
  for (const [i, w] of weights.entries()) {
    if (r < w) return top[i];
    r -= w;
  }
  return top[top.length - 1];
}

// shared list: the same verse for everyone on a day; walks the library in a fixed shuffled order
export function sharedListPick<
  V extends { id: string; seasons: readonly string[] },
>(verses: readonly V[], date: LocalDate, season: Season | null): V | null {
  if (!verses.length) return null;
  const inSeason = season
    ? verses.filter((v) => v.seasons.includes(season))
    : [];
  const pool = inSeason.length >= SHARED_SEASON_MIN ? inSeason : verses;
  const order = pool
    .map((v) => ({ v, key: createHash('sha256').update(v.id).digest('hex') }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const index =
    ((daysSinceEpoch(date) % order.length) + order.length) % order.length;
  return order[index].v;
}

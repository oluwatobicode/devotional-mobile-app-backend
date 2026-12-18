import { addDays, type LocalDate } from '../../common/utils/dates';
import type { SermonTopic, Track } from '../../generated/prisma/client';
import { BOOK_NAME_BY_ID } from '../sync/verse-refs';
import type { Theme } from '../../types/themes';

// signal sources and their themes (backend.md §12.3)

// book → themes it leans towards; every USFM book is listed
// prettier-ignore
export const BOOK_THEMES: Readonly<Record<string, readonly Theme[]>> = {
  GEN: ['faith', 'purpose'], EXO: ['protection', 'provision'], LEV: ['obedience', 'purity'],
  NUM: ['guidance', 'provision'], DEU: ['obedience', 'love'], JOS: ['courage', 'strength'],
  JDG: ['restoration', 'courage'], RUT: ['family', 'provision'], '1SA': ['courage', 'guidance'],
  '2SA': ['forgiveness', 'restoration'], '1KI': ['wisdom', 'obedience'], '2KI': ['faith', 'provision'],
  '1CH': ['praise', 'thanksgiving'], '2CH': ['obedience', 'restoration'], EZR: ['restoration', 'obedience'],
  NEH: ['work', 'strength'], EST: ['courage', 'purpose'], JOB: ['grief', 'waiting'],
  PSA: ['comfort', 'praise'], PRO: ['wisdom', 'work'], ECC: ['purpose', 'wisdom'],
  SNG: ['marriage', 'love'], ISA: ['comfort', 'hope'], JER: ['hope', 'purpose'],
  LAM: ['grief', 'hope'], EZK: ['restoration', 'hope'], DAN: ['courage', 'faith'],
  HOS: ['love', 'forgiveness'], JOL: ['restoration', 'hope'], AMO: ['obedience', 'guidance'],
  OBA: ['protection', 'hope'], JON: ['obedience', 'forgiveness'], MIC: ['obedience', 'hope'],
  NAM: ['protection', 'comfort'], HAB: ['waiting', 'faith'], ZEP: ['joy', 'love'],
  HAG: ['work', 'obedience'], ZEC: ['hope', 'restoration'], MAL: ['obedience', 'provision'],
  MAT: ['faith', 'obedience'], MRK: ['faith', 'healing'], LUK: ['love', 'healing'],
  JHN: ['love', 'faith'], ACT: ['courage', 'guidance'], ROM: ['faith', 'hope'],
  '1CO': ['love', 'purity'], '2CO': ['comfort', 'strength'], GAL: ['faith', 'love'],
  EPH: ['family', 'love'], PHP: ['joy', 'peace'], COL: ['wisdom', 'purpose'],
  '1TH': ['hope', 'comfort'], '2TH': ['hope', 'strength'], '1TI': ['wisdom', 'faith'],
  '2TI': ['courage', 'strength'], TIT: ['obedience', 'wisdom'], PHM: ['forgiveness', 'friendship'],
  HEB: ['faith', 'waiting'], JAS: ['faith', 'obedience'], '1PE': ['hope', 'strength'],
  '2PE': ['wisdom', 'hope'], '1JN': ['love', 'forgiveness'], '2JN': ['love', 'obedience'],
  '3JN': ['friendship', 'love'], JUD: ['faith', 'protection'], REV: ['hope', 'praise'],
};

// sermon topic → themes
export const SERMON_TOPIC_THEMES: Readonly<
  Record<SermonTopic, readonly Theme[]>
> = {
  FAITH: ['faith', 'courage'],
  PRAYER: ['faith', 'waiting'],
  PURPOSE: ['purpose', 'guidance'],
  FAMILY: ['family', 'marriage'],
  FINANCE: ['provision', 'work'],
  PURITY: ['purity', 'obedience'],
};

// sermon topic as the reason line says it
export const SERMON_TOPIC_LABELS: Readonly<Record<SermonTopic, string>> = {
  FAITH: 'faith',
  PRAYER: 'prayer',
  PURPOSE: 'purpose',
  FAMILY: 'family',
  FINANCE: 'finances',
  PURITY: 'purity',
};

// circle challenge → themes; unlisted challenges add nothing
export const CHALLENGE_THEMES: Readonly<Record<string, readonly Theme[]>> = {
  'prayer-21': ['faith', 'strength'],
  'thanks-40': ['thanksgiving', 'praise'],
  'fasting-7': ['strength', 'obedience'],
  'psalms-7': ['comfort', 'praise'],
  'proverbs-31': ['wisdom'],
  'gospels-30': ['faith', 'love'],
  'bible-year': ['wisdom', 'faith'],
};

// onboarding tracks → starting themes
export const TRACK_THEMES: Readonly<Record<Track, readonly Theme[]>> = {
  BIBLE: ['wisdom', 'guidance'],
  PRAYER: ['faith', 'peace'],
  SERMONS: ['purpose', 'faith'],
};

// prayer answered / still waiting after 30 days
export const ANSWERED_THEMES: readonly Theme[] = ['thanksgiving', 'praise'];
export const WAITING_THEMES: readonly Theme[] = ['waiting', 'faith', 'hope'];

// the app's bible sections, by position in the book list
// prettier-ignore
const SECTION_ENDS: readonly (readonly [lastBook: string, section: string])[] = [
  ['DEU', 'law'], ['EST', 'history'], ['SNG', 'poetry'], ['DAN', 'major-prophets'],
  ['MAL', 'minor-prophets'], ['JHN', 'gospels'], ['ACT', 'acts'], ['PHM', 'pauls-letters'],
  ['JUD', 'other-letters'], ['REV', 'revelation'],
];

const SECTION_BY_BOOK = new Map<string, string>();
{
  let i = 0;
  for (const id of BOOK_NAME_BY_ID.keys()) {
    SECTION_BY_BOOK.set(id, SECTION_ENDS[i][1]);
    if (id === SECTION_ENDS[i][0]) i++;
  }
}

// section id of a book, or null for an unknown code
export function sectionOf(book: string): string | null {
  return SECTION_BY_BOOK.get(book) ?? null;
}

// book name for reasons: "Psalms", "1 Corinthians"
export function bookName(book: string): string | null {
  return BOOK_NAME_BY_ID.get(book) ?? null;
}

export type Season = 'advent' | 'easter' | 'new-year';

// season as the reason line says it
export const SEASON_LABELS: Readonly<Record<Season, string>> = {
  advent: 'Advent',
  easter: 'Easter',
  'new-year': 'the new year',
};

// western easter sunday (anonymous gregorian algorithm)
export function easterSunday(year: number): LocalDate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// first sunday of advent: the fourth sunday before christmas
export function adventSunday(year: number): LocalDate {
  const christmas = new Date(Date.UTC(year, 11, 25));
  const back = christmas.getUTCDay() === 0 ? 7 : christmas.getUTCDay();
  return addDays(`${year}-12-25`, -back - 21);
}

// season of a day: advent sunday–24 dec, palm sunday–easter+7, 31 dec–7 jan
export function seasonOf(date: LocalDate): Season | null {
  const year = Number(date.slice(0, 4));
  const md = date.slice(5);
  if (md === '12-31' || (md >= '01-01' && md <= '01-07')) return 'new-year';
  if (date >= adventSunday(year) && md <= '12-24') return 'advent';
  const easter = easterSunday(year);
  if (date >= addDays(easter, -7) && date <= addDays(easter, 7)) {
    return 'easter';
  }
  return null;
}

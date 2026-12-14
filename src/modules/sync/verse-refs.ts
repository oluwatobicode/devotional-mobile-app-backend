import { MAX_VERSE, isChapterOf } from './bible-books';

/**
 * Prayer point verses, which the app keeps as display text: `{ ref: "Philippians 4:6–7" }`.
 * The server stores them as book, chapter and verses (`PrayerPointVerse`) and turns them back
 * into the same text for a pull. Mirrors the app's `parseRef` / `refName`
 * (lamb-app/src/components/prayer/helpers.ts), with the app's book names in the app's order
 * (lamb-app/src/data/bible-books.ts), so a short form matches the same book on both sides.
 */
const BOOKS: readonly (readonly [id: string, name: string])[] = [
  ['GEN', 'Genesis'], ['EXO', 'Exodus'], ['LEV', 'Leviticus'], ['NUM', 'Numbers'],
  ['DEU', 'Deuteronomy'], ['JOS', 'Joshua'], ['JDG', 'Judges'], ['RUT', 'Ruth'],
  ['1SA', '1 Samuel'], ['2SA', '2 Samuel'], ['1KI', '1 Kings'], ['2KI', '2 Kings'],
  ['1CH', '1 Chronicles'], ['2CH', '2 Chronicles'], ['EZR', 'Ezra'], ['NEH', 'Nehemiah'],
  ['EST', 'Esther'], ['JOB', 'Job'], ['PSA', 'Psalms'], ['PRO', 'Proverbs'],
  ['ECC', 'Ecclesiastes'], ['SNG', 'Song of Solomon'], ['ISA', 'Isaiah'], ['JER', 'Jeremiah'],
  ['LAM', 'Lamentations'], ['EZK', 'Ezekiel'], ['DAN', 'Daniel'], ['HOS', 'Hosea'],
  ['JOL', 'Joel'], ['AMO', 'Amos'], ['OBA', 'Obadiah'], ['JON', 'Jonah'], ['MIC', 'Micah'],
  ['NAM', 'Nahum'], ['HAB', 'Habakkuk'], ['ZEP', 'Zephaniah'], ['HAG', 'Haggai'],
  ['ZEC', 'Zechariah'], ['MAL', 'Malachi'], ['MAT', 'Matthew'], ['MRK', 'Mark'],
  ['LUK', 'Luke'], ['JHN', 'John'], ['ACT', 'Acts'], ['ROM', 'Romans'],
  ['1CO', '1 Corinthians'], ['2CO', '2 Corinthians'], ['GAL', 'Galatians'],
  ['EPH', 'Ephesians'], ['PHP', 'Philippians'], ['COL', 'Colossians'],
  ['1TH', '1 Thessalonians'], ['2TH', '2 Thessalonians'], ['1TI', '1 Timothy'],
  ['2TI', '2 Timothy'], ['TIT', 'Titus'], ['PHM', 'Philemon'], ['HEB', 'Hebrews'],
  ['JAS', 'James'], ['1PE', '1 Peter'], ['2PE', '2 Peter'], ['1JN', '1 John'],
  ['2JN', '2 John'], ['3JN', '3 John'], ['JUD', 'Jude'], ['REV', 'Revelation'],
]; // prettier-ignore

/** Book code → the app's name. */
export const BOOK_NAME_BY_ID: ReadonlyMap<string, string> = new Map(BOOKS);

export interface VerseRef {
  book: string;
  chapter: number;
  verse: number;
  verseEnd: number | null;
}

/** A book by its name ("Philippians"), a short form ("Phil"), its code ("PHP") or "Psalm". */
function findBook(name: string): string | undefined {
  const q = name.trim().toLowerCase().replace(/\.$/, '');
  if (!q) return undefined;
  if (q === 'psalm') return 'PSA';
  return (
    BOOKS.find(([, n]) => n.toLowerCase() === q)?.[0] ??
    BOOKS.find(([id, n]) => n.toLowerCase().startsWith(q) || id.toLowerCase() === q)?.[0]
  ); // prettier-ignore
}

/** Longer than any real reference ("Song of Solomon 8:14–14" is 23): not read at all. */
export const MAX_VERSE_REF_LENGTH = 60;

/**
 * "Philippians 4:6–7" → `{ book: "PHP", chapter: 4, verse: 6, verseEnd: 7 }`, or undefined when
 * it isn't a reference. Numbers are read as the app's `parseRef` reads them (any number of
 * digits, so "Genesis 1:0001" is Genesis 1:1). The server has chapter counts, not verse counts,
 * so a verse is only checked against the longest chapter (176); the app checks it against the
 * KJV text. An end verse past 176 makes the reference unreadable (the app doesn't bound it).
 */
export function parseVerseRef(ref: string): VerseRef | undefined {
  if (ref.length > MAX_VERSE_REF_LENGTH) return undefined;
  const match = ref.trim().match(/^(.+?)\s+(\d+):(\d+)(?:\s*[-–]\s*(\d+))?$/);
  if (!match) return undefined;
  const book = findBook(match[1]);
  if (!book) return undefined;
  const chapter = Number(match[2]);
  const verse = Number(match[3]);
  const end = match[4] ? Number(match[4]) : null;
  if (!isChapterOf(book, chapter) || verse < 1 || verse > MAX_VERSE) {
    return undefined;
  }
  if (end !== null && end > MAX_VERSE) return undefined;
  return { book, chapter, verse, verseEnd: end && end > verse ? end : null };
}

/** The app's display text for a reference: "Philippians 4:6–7", "Psalm 23:1". */
export function verseRefName(ref: VerseRef): string {
  const name =
    ref.book === 'PSA' ? 'Psalm' : (BOOK_NAME_BY_ID.get(ref.book) ?? ref.book);
  return `${name} ${ref.chapter}:${ref.verse}${ref.verseEnd ? `–${ref.verseEnd}` : ''}`;
}

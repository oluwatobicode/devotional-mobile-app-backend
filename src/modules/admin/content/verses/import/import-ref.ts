import { CHAPTERS_BY_BOOK, MAX_VERSE } from '../../../../sync/bible-books';
import { BOOK_NAME_BY_ID } from '../../../../sync/verse-refs';
import { parseVerseRef, type VerseRef } from '../admin-verses.dto';

// common short forms that aren't a unique start of the book's name
const ALIASES: Readonly<Record<string, string>> = {
  psalm: 'PSA', pss: 'PSA', jdg: 'JDG', jdgs: 'JDG',
  '1 kgs': '1KI', '2 kgs': '2KI', 'song of songs': 'SNG', canticles: 'SNG',
  sos: 'SNG', qoh: 'ECC', mt: 'MAT', mk: 'MRK', mrk: 'MRK', lk: 'LUK',
  jn: 'JHN', jhn: 'JHN', phil: 'PHP', php: 'PHP', phlm: 'PHM', philem: 'PHM',
  jas: 'JAS', jud: 'JUD', jude: 'JUD', rv: 'REV', revelations: 'REV',
  '1 jn': '1JN', '2 jn': '2JN', '3 jn': '3JN', '1 pt': '1PE', '2 pt': '2PE',
}; // prettier-ignore

export type ImportRefResult =
  { ok: true; ref: VerseRef } | { ok: false; reason: string };

const NAMES = [...BOOK_NAME_BY_ID].map(([id, name]) => ({
  id,
  key: name.toLowerCase(),
  name,
}));

// lowercase, no dots, "I John" / "First John" / "1John" → "1 john"
function bookKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\./g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(iii|third|3rd)\s+/, '3 ')
    .replace(/^(ii|second|2nd)\s+/, '2 ')
    .replace(/^(i|first|1st)\s+/, '1 ')
    .replace(/^([1-3])(?=[a-z])/, '$1 ');
}

// A book by full name, common short form, USFM code or a unique start of its name.
export function findImportBook(
  raw: string,
): { ok: true; book: string } | { ok: false; reason: string } {
  const key = bookKey(raw);
  if (!key) return { ok: false, reason: 'The book is missing.' };
  const exact =
    NAMES.find((b) => b.key === key)?.id ??
    (Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined);
  if (exact) return { ok: true, book: exact };
  const code = key.replace(/\s/g, '').toUpperCase();
  if (Object.hasOwn(CHAPTERS_BY_BOOK, code)) return { ok: true, book: code };
  const starts = NAMES.filter((b) => b.key.startsWith(key));
  if (starts.length === 1 && key.replace(/[^a-z]/g, '').length >= 2) {
    return { ok: true, book: starts[0].id };
  }
  if (starts.length > 1) {
    return {
      ok: false,
      reason: `"${raw.trim()}" could be ${starts.map((b) => b.name).join(', ')}. Write the book out.`,
    };
  }
  return { ok: false, reason: `"${raw.trim()}" isn't a book of the Bible.` };
}

const HUMAN = /^(.+?)\s*(\d{1,3})\s*:\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?$/;
const CROSS_CHAPTER = /^(.+?)\s*\d{1,3}\s*:\s*\d{1,3}\s*[-–—]\s*\d{1,3}\s*:/;
const HOW = 'Write it like John 3:16, Psalm 23:1-3 or JHN.3.16.';

// "John 3:16", "Ps 23:1–3" or USFM "JHN.3.16"; checked against the KJV chapters
export function parseImportRef(raw: string): ImportRefResult {
  const input = raw.trim();
  if (!input) return { ok: false, reason: 'The reference is missing.' };
  if (input.length > 60) {
    return { ok: false, reason: `The reference is too long. ${HOW}` };
  }
  let ref: VerseRef | null;
  if (/^[1-3A-Za-z][A-Za-z0-9]{2}\.\d/.test(input)) {
    ref = parseVerseRef(input);
    if (!ref) return { ok: false, reason: `Can't read "${input}". ${HOW}` };
    if (!Object.hasOwn(CHAPTERS_BY_BOOK, ref.book)) {
      return { ok: false, reason: `"${ref.book}" isn't a USFM book code.` };
    }
  } else {
    if (CROSS_CHAPTER.test(input)) {
      return {
        ok: false,
        reason: `"${input}" spans chapters; a verse stays in one chapter.`,
      };
    }
    const m = HUMAN.exec(input);
    if (!m) return { ok: false, reason: `Can't read "${input}". ${HOW}` };
    const found = findImportBook(m[1]);
    if (!found.ok) return found;
    const id = `${found.book}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}`;
    ref = parseVerseRef(id);
    if (!ref) {
      return {
        ok: false,
        reason: `"${input}" isn't a verse (or the range runs backwards).`,
      };
    }
  }
  const chapters = CHAPTERS_BY_BOOK[ref.book];
  const name = BOOK_NAME_BY_ID.get(ref.book) ?? ref.book;
  if (ref.chapter > chapters) {
    return {
      ok: false,
      reason: `${name} has ${chapters} chapter${chapters === 1 ? '' : 's'}.`,
    };
  }
  if (Math.max(ref.verse, ref.verseEnd ?? 0) > MAX_VERSE) {
    return {
      ok: false,
      reason: `No chapter has more than ${MAX_VERSE} verses.`,
    };
  }
  return { ok: true, ref };
}

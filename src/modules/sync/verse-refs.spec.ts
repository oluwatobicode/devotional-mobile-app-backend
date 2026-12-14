import { CHAPTERS_BY_BOOK } from './bible-books';
import { BOOK_NAME_BY_ID, parseVerseRef, verseRefName } from './verse-refs';

describe('prayer point verse references (the app’s display text)', () => {
  it('has a name for every book the server knows', () => {
    expect([...BOOK_NAME_BY_ID.keys()].sort()).toEqual(
      Object.keys(CHAPTERS_BY_BOOK).sort(),
    );
  });

  it.each([
    ['Philippians 4:6–7', { book: 'PHP', chapter: 4, verse: 6, verseEnd: 7 }],
    ['phil 4:6-7', { book: 'PHP', chapter: 4, verse: 6, verseEnd: 7 }],
    ['Psalm 46:10', { book: 'PSA', chapter: 46, verse: 10, verseEnd: null }],
    ['Psalms 23:1', { book: 'PSA', chapter: 23, verse: 1, verseEnd: null }],
    [
      '1 Corinthians 13:4',
      { book: '1CO', chapter: 13, verse: 4, verseEnd: null },
    ],
    [
      'Song of Solomon 2:4',
      { book: 'SNG', chapter: 2, verse: 4, verseEnd: null },
    ],
    ['JHN 3:16', { book: 'JHN', chapter: 3, verse: 16, verseEnd: null }],
    ['Isaiah 26:3–3', { book: 'ISA', chapter: 26, verse: 3, verseEnd: null }],
    // A short form takes the first book in the app's order, as the app does.
    ['J 1:1', { book: 'JOS', chapter: 1, verse: 1, verseEnd: null }],
    // Digits as the app's parseRef reads them: leading zeros are fine.
    ['Genesis 1:0001', { book: 'GEN', chapter: 1, verse: 1, verseEnd: null }],
    ['Genesis 001:1', { book: 'GEN', chapter: 1, verse: 1, verseEnd: null }],
  ])('%s', (ref, expected) => {
    expect(parseVerseRef(ref)).toEqual(expected);
  });

  it.each([
    '',
    'Hello 1:1',
    'John 22:1',
    'John 3',
    'John 3:0',
    'Psalm 119:177',
    'John 3:16-200',
    'Psalm 119:170–180',
    'Genesis 1:99999999999999999999',
    `John 3:16${' '.repeat(60)}`,
  ])('refuses %p', (ref) => {
    expect(parseVerseRef(ref)).toBeUndefined();
  });

  it('prints the app’s tidy name back', () => {
    expect(verseRefName(parseVerseRef('phil 4:6-7')!)).toBe(
      'Philippians 4:6–7',
    );
    expect(verseRefName(parseVerseRef('Psalms 23:1')!)).toBe('Psalm 23:1');
    expect(verseRefName(parseVerseRef('1co 13:4')!)).toBe('1 Corinthians 13:4');
  });
});

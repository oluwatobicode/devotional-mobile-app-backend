import {
  adminVerseCreateSchema,
  adminVersePatchSchema,
  parseVerseRef,
} from './admin-verses.dto';

describe('parseVerseRef', () => {
  it('reads a single verse and a range', () => {
    expect(parseVerseRef('PHP.4.13')).toEqual({
      id: 'PHP.4.13',
      book: 'PHP',
      chapter: 4,
      verse: 13,
      verseEnd: null,
    });
    expect(parseVerseRef(' lam.3.22-23 ')).toEqual({
      id: 'LAM.3.22-23',
      book: 'LAM',
      chapter: 3,
      verse: 22,
      verseEnd: 23,
    });
    expect(parseVerseRef('1CO.13.4')?.book).toBe('1CO');
  });

  it('folds a one-verse range and normalises leading zeros', () => {
    expect(parseVerseRef('JHN.3.16-16')?.id).toBe('JHN.3.16');
    expect(parseVerseRef('JHN.03.016')?.id).toBe('JHN.3.16');
  });

  it('refuses what is not a reference', () => {
    for (const bad of [
      '',
      'John 3:16',
      'JHN.3',
      'JHN.0.1',
      'JHN.3.0',
      'JHN.3.17-16',
      'JOHN.3.16',
      'JHN.3.16-',
    ]) {
      expect(parseVerseRef(bad)).toBeNull();
    }
  });
});

describe('verse DTOs', () => {
  it('creates a draft with defaults and drops repeated themes', () => {
    const parsed = adminVerseCreateSchema.parse({
      ref: 'PSA.23.1',
      text: 'The LORD is my shepherd; I shall not want.',
      themes: ['peace', 'peace'],
    });
    expect(parsed.ref.id).toBe('PSA.23.1');
    expect(parsed.thought).toBe('');
    expect(parsed.themes).toEqual(['peace']);
    expect(parsed.seasons).toEqual([]);
  });

  it('refuses unknown themes and seasons, and approving through PATCH', () => {
    const base = { ref: 'PSA.23.1', text: 'x' };
    expect(
      adminVerseCreateSchema.safeParse({ ...base, themes: ['luck'] }).success,
    ).toBe(false);
    expect(
      adminVerseCreateSchema.safeParse({ ...base, seasons: ['lent'] }).success,
    ).toBe(false);
    expect(
      adminVersePatchSchema.safeParse({ status: 'APPROVED' }).success,
    ).toBe(false);
    expect(adminVersePatchSchema.safeParse({}).success).toBe(false);
  });
});

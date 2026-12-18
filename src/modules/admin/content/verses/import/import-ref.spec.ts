import { findImportBook, parseImportRef } from './import-ref';

const id = (raw: string) => {
  const r = parseImportRef(raw);
  return r.ok ? r.ref.id : `ERR: ${r.reason}`;
};

describe('parseImportRef', () => {
  it('reads full book names, single verses and ranges', () => {
    expect(id('John 3:16')).toBe('JHN.3.16');
    expect(id('Psalm 23:1-3')).toBe('PSA.23.1-3');
    expect(id('Psalms 119:105')).toBe('PSA.119.105');
    expect(id('Philippians 4:6–7')).toBe('PHP.4.6-7');
    expect(id('Song of Solomon 2:4')).toBe('SNG.2.4');
    expect(id('  Lamentations 3:22 - 23 ')).toBe('LAM.3.22-23');
    expect(id('john 3 : 16')).toBe('JHN.3.16');
  });

  it('gives the parts of the reference', () => {
    expect(parseImportRef('1 Corinthians 13:4-7')).toEqual({
      ok: true,
      ref: {
        id: '1CO.13.4-7',
        book: '1CO',
        chapter: 13,
        verse: 4,
        verseEnd: 7,
      },
    });
  });

  it('reads numbered books written several ways', () => {
    for (const raw of [
      '1 John 4:8',
      '1John 4:8',
      'I John 4:8',
      'First John 4:8',
      '1st John 4:8',
      '1 Jn 4:8',
    ]) {
      expect(id(raw)).toBe('1JN.4.8');
    }
    expect(id('II Timothy 1:7')).toBe('2TI.1.7');
    expect(id('3 John 1:2')).toBe('3JN.1.2');
  });

  it('reads common abbreviations', () => {
    expect(id('Gen 1:1')).toBe('GEN.1.1');
    expect(id('Ps 46:1')).toBe('PSA.46.1');
    expect(id('Prov. 3:5-6')).toBe('PRO.3.5-6');
    expect(id('Isa 40:31')).toBe('ISA.40.31');
    expect(id('Phil 4:13')).toBe('PHP.4.13');
    expect(id('Phlm 1:6')).toBe('PHM.1.6');
    expect(id('Jas 1:5')).toBe('JAS.1.5');
    expect(id('Jn 14:27')).toBe('JHN.14.27');
    expect(id('Matt 11:28')).toBe('MAT.11.28');
    expect(id('Rom 8:28')).toBe('ROM.8.28');
    expect(id('Rev 21:4')).toBe('REV.21.4');
    expect(id('Judg 6:12')).toBe('JDG.6.12');
  });

  it('reads USFM codes, as an id or as the book', () => {
    expect(id('JHN.3.16')).toBe('JHN.3.16');
    expect(id('psa.23.1-3')).toBe('PSA.23.1-3');
    expect(id('JHN.3.16-16')).toBe('JHN.3.16');
    expect(id('JHN 3:16')).toBe('JHN.3.16');
    expect(id('1CO 13:4')).toBe('1CO.13.4');
  });

  it('refuses ambiguous abbreviations and unknown books', () => {
    expect(id('Jo 3:16')).toMatch(/could be Joshua, Job, Joel, Jonah, John/);
    expect(id('Ma 1:1')).toMatch(/could be/);
    expect(id('Hezekiah 1:1')).toMatch(/isn't a book of the Bible/);
    expect(id('XYZ.1.1')).toMatch(/isn't a USFM book code/);
    expect(id('J 1:1')).toMatch(/could be|isn't a book/);
    expect(id('constructor 1:1')).toMatch(/isn't a book of the Bible/);
  });

  it('refuses bad numbers and shapes', () => {
    expect(id('')).toMatch(/missing/);
    expect(id('John')).toMatch(/Can't read/);
    expect(id('John 3')).toMatch(/Can't read/);
    expect(id('John 3:16a')).toMatch(/Can't read/);
    expect(id('John 0:1')).toMatch(/isn't a verse/);
    expect(id('John 3:0')).toMatch(/isn't a verse/);
    expect(id('John 3:17-16')).toMatch(/backwards/);
    expect(id('John 22:1')).toBe('ERR: John has 21 chapters.');
    expect(id('Jude 2:1')).toBe('ERR: Jude has 1 chapter.');
    expect(id('Psalm 119:177')).toMatch(/176 verses/);
    expect(id('JHN.30.1')).toMatch(/21 chapters/);
    expect(id('John 3:16-4:2')).toMatch(/spans chapters/);
    expect(id('JHN.3')).toMatch(/Can't read/);
    expect(id('John 3:16'.padEnd(80, ' x'))).toMatch(/too long|Can't read/);
  });
});

describe('findImportBook', () => {
  it('prefers a full name, then a short form, then a code, then a unique start', () => {
    expect(findImportBook('Job')).toEqual({ ok: true, book: 'JOB' });
    expect(findImportBook('Jude')).toEqual({ ok: true, book: 'JUD' });
    expect(findImportBook('Psalm')).toEqual({ ok: true, book: 'PSA' });
    expect(findImportBook('EZK')).toEqual({ ok: true, book: 'EZK' });
    expect(findImportBook('Ezek')).toEqual({ ok: true, book: 'EZK' });
    expect(findImportBook('Rev.')).toEqual({ ok: true, book: 'REV' });
  });
});

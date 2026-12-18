import { parseCsv } from './csv';
import { parseImportRef } from './import-ref';
import {
  MAX_IMPORT_ROWS,
  validateVerseCsv,
  VerseImportError,
} from './verse-import';

// Phase 6 test agent: hostile csv files for verses:import (no database)

const HEADER = 'ref,text,thought,themes,seasons';
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n');
const reasonsOf = (input: string) =>
  validateVerseCsv(input).invalid.flatMap((r) => r.reasons);

describe('verses:import csv (adversarial)', () => {
  it('formula-looking text is kept verbatim as text (no csv export exists)', () => {
    const { valid, invalid } = validateVerseCsv(
      csv(`John 3:16,"=cmd|' /C calc'!A0",@SUM(1+1),peace,`),
    );
    expect(invalid).toEqual([]);
    expect(valid[0].verse.text).toBe("=cmd|' /C calc'!A0");
    expect(valid[0].verse.thought).toBe('@SUM(1+1)');
  });

  it('a formula in the ref is refused as a reference', () => {
    expect(validateVerseCsv(csv('=HYPERLINK("x"),text')).invalid).toHaveLength(
      1,
    );
  });

  it('giant fields are refused with the API’s limits', () => {
    const r = reasonsOf(
      csv(`John 3:16,"${'a'.repeat(2001)}","${'b'.repeat(601)}",peace,`),
    );
    expect(r.join(' ')).toMatch(/2,000/);
    expect(r.join(' ')).toMatch(/600/);
  });

  it('a 1 MB field is read and refused, not crashed on', () => {
    expect(reasonsOf(csv(`John 3:16,"${'x'.repeat(1_000_000)}"`))).toHaveLength(
      1,
    );
  });

  it('unbalanced quotes refuse the file and name the line', () => {
    expect(() =>
      validateVerseCsv(csv('John 3:16,"never closed', 'Ps 23:1,x')),
    ).toThrow(/Line 2/);
    expect(() => validateVerseCsv(csv('John 3:16,"a"b"'))).toThrow(
      VerseImportError,
    );
  });

  it('mixed CRLF, LF and CR line endings are all row breaks with the right lines', () => {
    const recs = parseCsv(
      `${HEADER}\r\nJohn 3:16,a\nJohn 3:17,b\rJohn 3:18,c\r\n`,
    );
    expect(recs.map((r) => [r.line, r.fields[0]])).toEqual([
      [1, 'ref'],
      [2, 'John 3:16'],
      [3, 'John 3:17'],
      [4, 'John 3:18'],
    ]);
  });

  it('Fixed: NUL bytes fail validation (Postgres text cannot store them)', () => {
    const { valid, invalid } = validateVerseCsv(
      csv('John 3:16,"For God\u0000so loved",,peace,'),
    );
    expect(valid).toHaveLength(0);
    expect(invalid).toHaveLength(1);
  });

  it('a BOM mid-file (in a header or ref cell) is ignored like whitespace', () => {
    const { valid, invalid } = validateVerseCsv(
      `\uFEFFref,\uFEFFtext\n\uFEFFJohn 3:16,\uFEFFFor God so loved\n`,
    );
    expect(invalid).toEqual([]);
    expect(valid[0].verse.ref.id).toBe('JHN.3.16');
    expect(valid[0].verse.text).toBe('For God so loved');
  });

  it('duplicate, unknown and prototype-named headers refuse the file', () => {
    for (const header of [
      'ref,text,REF',
      'ref,text,__proto__',
      'ref,text,constructor',
      'ref, text ,Text',
      'text,thought',
    ]) {
      expect(() => validateVerseCsv(`${header}\nJohn 3:16,a`)).toThrow(
        VerseImportError,
      );
    }
  });

  it('20,000 rows are read; 20,001 refuse the file', () => {
    const row = 'Ps 1:1,x';
    const make = (n: number) =>
      `ref,text\n${Array.from({ length: n }, () => row).join('\n')}`;
    expect(validateVerseCsv(make(MAX_IMPORT_ROWS)).rows).toBe(MAX_IMPORT_ROWS);
    expect(() => validateVerseCsv(make(MAX_IMPORT_ROWS + 1))).toThrow(
      /20000|20,000/,
    );
  });

  it('blank-looking rows of commas are skipped, not counted', () => {
    expect(validateVerseCsv(csv(',,,,', '  ,  ', 'John 3:16,a')).rows).toBe(1);
  });

  it('extra fields make the row invalid', () => {
    expect(
      reasonsOf(csv('John 3:16,a,b,peace,advent,extra')).join(' '),
    ).toMatch(/fields/);
  });

  it('the same verse written three ways is one verse; later rows invalid', () => {
    const { valid, invalid } = validateVerseCsv(
      csv('John 3:16,a', 'JHN.3.16,b', 'jn 3:16-16,c', 'jhn.3.16,d'),
    );
    expect(valid).toHaveLength(1);
    expect(invalid.map((r) => r.line)).toEqual([3, 4, 5]);
  });

  it('themes and seasons: case, spacing, unknown names, too many', () => {
    const ok = validateVerseCsv(csv('John 3:16,a,, Peace | HOPE ;love,ADVENT'));
    expect(ok.valid[0].verse.themes).toEqual(['peace', 'hope', 'love']);
    expect(ok.valid[0].verse.seasons).toEqual(['advent']);
    expect(reasonsOf(csv('John 3:16,a,,peace|<script>,'))[0]).toMatch(
      /<script>/,
    );
    expect(reasonsOf(csv('John 3:16,a,,,christmas'))[0]).toMatch(/christmas/);
  });
});

describe('verses:import references (adversarial)', () => {
  it.each([
    'Jоhn 3:16', // Cyrillic o
    'John ３:１６', // full-width digits
    'John ٣:١٦', // Arabic-Indic digits
    'John 3‒16',
    'John 3:16-3:18',
    'John 0:1',
    'John 3:0',
    'John 22:1',
    'Psalm 151:1',
    'Psalm 119:177',
    'Obadiah 2:1',
    'JHN.0.1',
    'JHN.3.0',
    'XYZ.1.1',
    'John 3:17-16',
    'Jo 1:1',
    '__proto__ 1:1',
    'constructor 1:1',
    'toString 1:1',
    'hasOwnProperty 1:1',
    'John 1000:1',
    '',
    ' ',
    `${'John '.repeat(20)}3:16`,
  ])('refuses %p', (ref) => {
    expect(parseImportRef(ref).ok).toBe(false);
  });

  it.each([
    ['Psalm 119:176', 'PSA.119.176'],
    ['Obadiah 1:21', 'OBA.1.21'],
    ['Revelation 22:21', 'REV.22.21'],
    ['III John 1:14', '3JN.1.14'],
    ['1st Cor. 13:4—7', '1CO.13.4-7'],
    ['song of songs 2:1', 'SNG.2.1'],
  ])('reads %p', (ref, id) => {
    const r = parseImportRef(ref);
    expect(r.ok && r.ref.id).toBe(id);
  });

  it('a verse past the chapter’s real end is accepted (only 176 is checked; as built)', () => {
    // John 3 has 36 verses in the KJV; the as-built rule is the 176 maximum
    const r = parseImportRef('John 3:99');
    expect(r.ok && r.ref.id).toBe('JHN.3.99');
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  formatVerseImportReport,
  parseVerseImportArgs,
  splitList,
  validateVerseCsv,
  VerseImportError,
  verseImportSummaryLine,
  type VerseImportReport,
} from './verse-import';

const HEADER = 'ref,text,thought,themes,seasons';
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n');

describe('splitList', () => {
  it('splits on | or ;, trims, lowercases and drops empties', () => {
    expect(splitList('Peace | hope;JOY||')).toEqual(['peace', 'hope', 'joy']);
    expect(splitList('')).toEqual([]);
  });
});

describe('validateVerseCsv', () => {
  it('accepts a good row with the admin API rules applied', () => {
    const { valid, invalid, rows } = validateVerseCsv(
      csv(
        'John 3:16,"  For God so loved the world. ",A thought,love|faith|love,easter',
      ),
    );
    expect(rows).toBe(1);
    expect(invalid).toEqual([]);
    expect(valid).toEqual([
      {
        line: 2,
        verse: {
          ref: {
            id: 'JHN.3.16',
            book: 'JHN',
            chapter: 3,
            verse: 16,
            verseEnd: null,
          },
          text: 'For God so loved the world.',
          thought: 'A thought',
          themes: ['love', 'faith'],
          seasons: ['easter'],
        },
      },
    ]);
  });

  it('takes columns in any order and case; thought, themes and seasons are optional', () => {
    const { valid, invalid } = validateVerseCsv(
      'TEXT,Ref\n"Jesus wept.",John 11:35\n',
    );
    expect(invalid).toEqual([]);
    expect(valid[0].verse).toMatchObject({
      text: 'Jesus wept.',
      thought: '',
      themes: [],
      seasons: [],
    });
  });

  it('reports each bad row with its line and reasons', () => {
    const { valid, invalid } = validateVerseCsv(
      csv(
        'Jo 3:16,text,,,',
        'John 3:16,,,,',
        'John 3:17,text,,anxeity|peace,christmas',
        `John 3:18,text,${'x'.repeat(601)},,`,
        'John 3:19,text,,a|b|c|d|e|f|g,',
        'John 3:20,text,,,,extra',
      ),
    );
    expect(valid).toEqual([]);
    const byLine = Object.fromEntries(invalid.map((r) => [r.line, r.reasons]));
    expect(byLine[2][0]).toMatch(/could be/);
    expect(byLine[3]).toEqual(['text: Please add the verse text.']);
    expect(byLine[4]).toEqual([
      '"anxeity" isn\'t a theme (see src/types/themes.ts).',
      '"christmas" isn\'t a season (advent, easter, new-year).',
    ]);
    expect(byLine[5]).toEqual([
      'thought: A thought can be up to 600 characters.',
    ]);
    expect(byLine[6]).toContain('themes: Pick up to 6 themes.');
    expect(byLine[7][0]).toMatch(/Has 6 fields but the header has 5/);
    expect(invalid.find((r) => r.line === 2)?.ref).toBe('Jo 3:16');
  });

  it('reports a verse that is in the file twice, however it is written', () => {
    const { valid, invalid } = validateVerseCsv(
      csv('John 3:16,a,,,', 'Jn 3:16,b,,,', 'JHN.3.16,c,,,', 'Psalm 23:1,d,,,'),
    );
    expect(valid.map((r) => r.verse.ref.id)).toEqual(['JHN.3.16', 'PSA.23.1']);
    expect(invalid).toEqual([
      {
        line: 3,
        ref: 'Jn 3:16',
        reasons: ['Same verse (JHN.3.16) as line 2.'],
      },
      {
        line: 4,
        ref: 'JHN.3.16',
        reasons: ['Same verse (JHN.3.16) as line 2.'],
      },
    ]);
  });

  it('numbers rows by file line, past multi-line text and blank lines', () => {
    const { valid } = validateVerseCsv(
      `\uFEFF${HEADER}\r\n\r\n"John 3:16","line one\r\nline two",,,\r\nJohn 3:17,x,,,\r\n`,
    );
    expect(valid.map((r) => r.line)).toEqual([3, 5]);
    expect(valid[0].verse.text).toBe('line one\r\nline two');
  });

  it('refuses a bad file as a whole', () => {
    expect(() => validateVerseCsv('')).toThrow('The file is empty.');
    expect(() => validateVerseCsv('ref,body\nx,y')).toThrow(
      /unknown column "body"/,
    );
    expect(() => validateVerseCsv('ref,thought\nx,y')).toThrow(
      /header needs text/,
    );
    expect(() => validateVerseCsv('ref,text,ref\n')).toThrow(/is twice/);
    expect(() => validateVerseCsv(`${HEADER}\n"open`)).toThrow(
      VerseImportError,
    );
  });

  it('accepts the shipped example file', () => {
    const file = readFileSync(
      resolve(__dirname, '../../../../../../prisma/data/verses.example.csv'),
      'utf8',
    );
    const { valid, invalid } = validateVerseCsv(file);
    expect(invalid).toEqual([]);
    expect(valid.map((r) => r.verse.ref.id)).toEqual([
      'JHN.3.16',
      'PHP.4.6-7',
      'PSA.23.1-3',
      'ISA.40.31',
      'LAM.3.22-23',
    ]);
  });
});

describe('parseVerseImportArgs', () => {
  it('reads the flags', () => {
    expect(
      parseVerseImportArgs(['--file', 'v.csv', '--dry-run', '--allow-partial']),
    ).toEqual({ file: 'v.csv', dryRun: true, allowPartial: true, help: false });
    expect(parseVerseImportArgs(['--file=a b.csv']).file).toBe('a b.csv');
    expect(parseVerseImportArgs(['-h']).help).toBe(true);
  });

  it('refuses unknown flags and a missing path', () => {
    expect(() => parseVerseImportArgs(['--force'])).toThrow(/Unknown option/);
    expect(() => parseVerseImportArgs(['--file'])).toThrow(/needs a path/);
    expect(() => parseVerseImportArgs(['--file', '--dry-run'])).toThrow(
      /needs a path/,
    );
  });
});

describe('report output', () => {
  const report: VerseImportReport = {
    dryRun: false,
    written: false,
    rows: 4,
    created: ['JHN.3.16'],
    updated: [],
    unchanged: [],
    skipped: [{ id: 'PSA.23.1', line: 3, status: 'APPROVED' }],
    invalid: [{ line: 4, ref: 'Jo 1:1', reasons: ['bad', 'worse'] }],
  };

  it('lists skipped and invalid rows and says why nothing was written', () => {
    const text = formatVerseImportReport(report);
    expect(text).toContain('Created (would be): 1');
    expect(text).toContain('line 3: PSA.23.1 is APPROVED');
    expect(text).toContain('line 4 (Jo 1:1): bad worse');
    expect(text).toContain('--allow-partial');
    expect(formatVerseImportReport({ ...report, dryRun: true })).toContain(
      'Dry run: nothing was written.',
    );
  });

  it('logs one line', () => {
    const line = verseImportSummaryLine('v.csv', report);
    expect(line).not.toContain('\n');
    expect(line).toBe(
      'verses:import file=v.csv rows=4 created=1 updated=0 unchanged=0 skipped=1 invalid=1 dryRun=false written=false',
    );
  });
});

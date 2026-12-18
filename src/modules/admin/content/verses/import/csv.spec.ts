import { CsvError, parseCsv } from './csv';

const rows = (s: string) => parseCsv(s).map((r) => r.fields);

describe('parseCsv', () => {
  it('reads plain rows with LF or CRLF', () => {
    expect(rows('a,b\n1,2\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(rows('a,b\r\n1,2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(rows('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('keeps commas, doubled quotes and newlines inside quotes', () => {
    const csv = 'ref,text\nJohn 3:16,"For God, so ""loved""\nthe world"\n';
    expect(rows(csv)).toEqual([
      ['ref', 'text'],
      ['John 3:16', 'For God, so "loved"\nthe world'],
    ]);
  });

  it('numbers records by the line they start on', () => {
    const csv = 'h\n"one\ntwo\nthree"\n\nnext\n';
    expect(parseCsv(csv).map((r) => r.line)).toEqual([1, 2, 6]);
  });

  it('strips a byte order mark', () => {
    expect(rows('\uFEFFref,text\nx,y')[0]).toEqual(['ref', 'text']);
  });

  it('skips blank lines and rows of empty fields', () => {
    expect(rows('a\n\n\r\n  \n,,\nb\n')).toEqual([['a'], ['b']]);
  });

  it('keeps empty fields, quoted empties and a trailing empty field', () => {
    expect(rows('a,,"",\n')).toEqual([['a', '', '', '']]);
    expect(rows('x,""')).toEqual([['x', '']]);
  });

  it('allows spaces around a quoted field', () => {
    expect(rows('a, "b, c" ,d')).toEqual([['a', 'b, c', 'd']]);
  });

  it('keeps a quote in the middle of an unquoted field', () => {
    expect(rows('say 5" long,x')).toEqual([['say 5" long', 'x']]);
  });

  it('refuses an unclosed quote, naming the line it opened on', () => {
    expect(() => parseCsv('a\nb,"open\nstill')).toThrow(CsvError);
    expect(() => parseCsv('a\nb,"open\nstill')).toThrow(/^Line 2:/);
  });

  it('refuses text after a closing quote', () => {
    expect(() => parseCsv('"a"b,c')).toThrow(/after a closing quote/);
  });

  it('returns nothing for an empty file', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\uFEFF\n\n')).toEqual([]);
  });
});

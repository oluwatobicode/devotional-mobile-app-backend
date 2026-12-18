// small RFC 4180 csv reader: quoted fields may hold commas, quotes and newlines
export interface CsvRecord {
  // file line the record starts on (1-based)
  line: number;
  fields: string[];
}

export class CsvError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`Line ${line}: ${message}`);
  }
}

// Parses CSV text; strips a BOM, accepts CRLF or LF, skips blank lines.
export function parseCsv(input: string): CsvRecord[] {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let line = 1;
  let recordLine = 1;
  let quoted = false;
  let afterQuote = false;
  let quoteLine = 1;

  const endField = () => {
    fields.push(field);
    field = '';
    afterQuote = false;
  };
  const endRecord = () => {
    endField();
    // blank line or a row of empty fields: skipped
    if (fields.some((f) => f.trim() !== '')) {
      records.push({ line: recordLine, fields });
    }
    fields = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === ',') {
      endField();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else if (afterQuote) {
      // spaces between a closing quote and the comma are fine
      if (ch === ' ' || ch === '\t') continue;
      throw new CsvError(
        'Unexpected text after a closing quote. Put the whole field in quotes and write a quote inside it as "".',
        line,
      );
    } else if (ch === '"' && field.trim() === '') {
      // a quote opens the field, even after spaces (`a, "b, c"`)
      field = '';
      quoted = true;
      quoteLine = line;
    } else {
      field += ch;
    }
  }
  if (quoted) {
    throw new CsvError('A quoted field is never closed.', quoteLine);
  }
  if (field !== '' || fields.length > 0 || afterQuote) endRecord();
  return records;
}

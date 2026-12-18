import { VerseStatus } from '../../../../../generated/prisma/enums';
import type { PrismaService } from '../../../../../prisma/prisma.service';
import {
  adminVerseCreateSchema,
  VERSE_SEASONS,
  type AdminVerseCreate,
} from '../admin-verses.dto';
import { isUniqueViolation } from '../../prisma-errors';
import { CsvError, parseCsv, type CsvRecord } from './csv';
import { parseImportRef } from './import-ref';

// csv → DRAFT verses; reviewed (non-DRAFT) verses are never overwritten
export const VERSE_IMPORT_COLUMNS = [
  'ref',
  'text',
  'thought',
  'themes',
  'seasons',
] as const;
type Column = (typeof VERSE_IMPORT_COLUMNS)[number];
const REQUIRED: readonly Column[] = ['ref', 'text'];

// Bigger files are refused before parsing (the full library is ~5,000 rows).
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 20_000;

export interface InvalidRow {
  line: number;
  ref: string;
  reasons: string[];
}

export interface ValidRow {
  line: number;
  verse: AdminVerseCreate;
}

export interface VerseImportReport {
  dryRun: boolean;
  // false when invalid rows stopped the write (or a dry run)
  written: boolean;
  rows: number;
  created: string[];
  updated: string[];
  unchanged: string[];
  skipped: { id: string; line: number; status: VerseStatus }[];
  invalid: InvalidRow[];
}

export class VerseImportError extends Error {}

// Splits a list cell on `|` or `;`, trimmed, lowercased, empties dropped.
export function splitList(cell: string): string[] {
  return cell
    .split(/[|;]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// Reads the header row: names in any order and case; ref and text required.
function readHeader(fields: string[], line: number): Map<Column, number> {
  const index = new Map<Column, number>();
  fields.forEach((raw, i) => {
    const name = raw.trim().toLowerCase();
    if (!name) return;
    if (!(VERSE_IMPORT_COLUMNS as readonly string[]).includes(name)) {
      throw new VerseImportError(
        `Line ${line}: unknown column "${raw.trim()}". Columns are ${VERSE_IMPORT_COLUMNS.join(', ')}.`,
      );
    }
    if (index.has(name as Column)) {
      throw new VerseImportError(`Line ${line}: column "${name}" is twice.`);
    }
    index.set(name as Column, i);
  });
  const missing = REQUIRED.filter((c) => !index.has(c));
  if (missing.length) {
    throw new VerseImportError(
      `Line ${line}: the header needs ${missing.join(' and ')}. Columns are ${VERSE_IMPORT_COLUMNS.join(', ')}.`,
    );
  }
  return index;
}

// Parses and checks every row with the admin API's rules; no database access.
export function validateVerseCsv(input: string): {
  valid: ValidRow[];
  invalid: InvalidRow[];
  rows: number;
} {
  let records: CsvRecord[];
  try {
    records = parseCsv(input);
  } catch (err) {
    if (err instanceof CsvError) throw new VerseImportError(err.message);
    throw err;
  }
  const [header, ...body] = records;
  if (!header) throw new VerseImportError('The file is empty.');
  if (body.length > MAX_IMPORT_ROWS) {
    throw new VerseImportError(
      `The file has ${body.length} rows; split it into files of up to ${MAX_IMPORT_ROWS}.`,
    );
  }
  const index = readHeader(header.fields, header.line);
  const valid: ValidRow[] = [];
  const invalid: InvalidRow[] = [];
  const firstLine = new Map<string, number>();

  for (const { line, fields } of body) {
    const cell = (c: Column) => {
      const i = index.get(c);
      return i === undefined ? '' : (fields[i] ?? '');
    };
    const reasons: string[] = [];
    if (fields.length > header.fields.length) {
      reasons.push(
        `Has ${fields.length} fields but the header has ${header.fields.length}; put text with commas in quotes.`,
      );
    }
    const rawRef = cell('ref').trim();
    const ref = parseImportRef(rawRef);
    if (!ref.ok) reasons.push(ref.reason);
    const parsed = adminVerseCreateSchema.safeParse({
      ref: ref.ok ? ref.ref.id : 'JHN.1.1', // ref already checked above
      text: cell('text'),
      thought: cell('thought'),
      themes: splitList(cell('themes')),
      seasons: splitList(cell('seasons')),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const message = issueMessage(issue.path, issue.message, fields, index);
        if (!reasons.includes(message)) reasons.push(message);
      }
    }
    if (ref.ok) {
      const seen = firstLine.get(ref.ref.id);
      if (seen !== undefined) {
        reasons.push(`Same verse (${ref.ref.id}) as line ${seen}.`);
      } else {
        firstLine.set(ref.ref.id, line);
      }
    }
    if (reasons.length || !parsed.success) {
      invalid.push({ line, ref: rawRef, reasons });
    } else {
      valid.push({ line, verse: parsed.data });
    }
  }
  return { valid, invalid, rows: body.length };
}

// names the bad theme or season; other messages are the admin API's own
function issueMessage(
  path: PropertyKey[],
  message: string,
  fields: string[],
  index: Map<Column, number>,
): string {
  const [field, at] = path;
  if ((field === 'themes' || field === 'seasons') && typeof at === 'number') {
    const value = splitList(fields[index.get(field)!] ?? '')[at];
    const what = field === 'themes' ? 'theme' : 'season';
    const list =
      field === 'themes' ? 'see src/types/themes.ts' : VERSE_SEASONS.join(', ');
    return `"${value}" isn't a ${what} (${list}).`;
  }
  return field ? `${String(field)}: ${message}` : message;
}

export interface VerseImportOptions {
  dryRun?: boolean;
  // write the valid rows even when some are invalid
  allowPartial?: boolean;
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

// Validates, plans and (unless a dry run or blocked by invalid rows) writes.
export async function importVerses(
  prisma: PrismaService,
  input: string,
  options: VerseImportOptions = {},
): Promise<VerseImportReport> {
  const { valid, invalid, rows } = validateVerseCsv(input);
  const dryRun = options.dryRun ?? false;
  const report: VerseImportReport = {
    dryRun,
    written: false,
    rows,
    created: [],
    updated: [],
    unchanged: [],
    skipped: [],
    invalid,
  };
  const write = !dryRun && (invalid.length === 0 || !!options.allowPartial);

  const plan = async (tx: Pick<PrismaService, 'verse'>) => {
    const ids = valid.map((r) => r.verse.ref.id);
    const existing = new Map(
      (await tx.verse.findMany({ where: { id: { in: ids } } })).map((v) => [
        v.id,
        v,
      ]),
    );
    const creates: ValidRow[] = [];
    const updates: ValidRow[] = [];
    for (const row of valid) {
      const { verse } = row;
      const current = existing.get(verse.ref.id);
      if (!current) {
        creates.push(row);
        report.created.push(verse.ref.id);
      } else if (current.status !== VerseStatus.DRAFT) {
        report.skipped.push({
          id: current.id,
          line: row.line,
          status: current.status,
        });
      } else if (
        current.text === verse.text &&
        current.thought === verse.thought &&
        sameList(current.themes, verse.themes) &&
        sameList(current.seasons, verse.seasons)
      ) {
        report.unchanged.push(current.id);
      } else {
        updates.push(row);
        report.updated.push(current.id);
      }
    }
    return { creates, updates };
  };

  if (!write) {
    await plan(prisma);
    return report;
  }

  let createIds: string[] = [];
  try {
    await prisma.$transaction(
      async (tx) => {
        const { creates, updates } = await plan(tx);
        createIds = creates.map((r) => r.verse.ref.id);
        if (creates.length) {
          await tx.verse.createMany({
            data: creates.map(({ verse }) => ({
              ...verse.ref,
              text: verse.text,
              thought: verse.thought,
              themes: verse.themes,
              seasons: verse.seasons,
              status: VerseStatus.DRAFT,
            })),
          });
        }
        for (const { verse } of updates) {
          // status in the filter: a verse approved meanwhile is left alone
          const { count } = await tx.verse.updateMany({
            where: { id: verse.ref.id, status: VerseStatus.DRAFT },
            data: {
              text: verse.text,
              thought: verse.thought,
              themes: verse.themes,
              seasons: verse.seasons,
            },
          });
          if (count === 0) {
            throw new VerseImportError(
              `${verse.ref.id} changed while importing; run the import again.`,
            );
          }
        }
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  } catch (err) {
    // a verse added (e.g. in the panel) between our plan and createMany
    if (!isUniqueViolation(err)) throw err;
    const added = await prisma.verse.findFirst({
      where: { id: { in: createIds } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    throw new VerseImportError(
      `Verse ${added?.id ?? 'in the file'} was added while importing; nothing was written. Run the import again.`,
    );
  }
  report.written = true;
  return report;
}

// The multi-line report printed by the CLI.
export function formatVerseImportReport(r: VerseImportReport): string {
  const out: string[] = [];
  const verb = r.written ? '' : ' (would be)';
  out.push(
    `${r.rows} row${r.rows === 1 ? '' : 's'} read.`,
    `Created${verb}: ${r.created.length}`,
    `Updated${verb}: ${r.updated.length}`,
    `Unchanged: ${r.unchanged.length}`,
    `Skipped (already reviewed, not overwritten): ${r.skipped.length}`,
  );
  for (const s of r.skipped) {
    out.push(`  line ${s.line}: ${s.id} is ${s.status}`);
  }
  out.push(`Invalid: ${r.invalid.length}`);
  for (const row of r.invalid) {
    out.push(
      `  line ${row.line}${row.ref ? ` (${row.ref})` : ''}: ${row.reasons.join(' ')}`,
    );
  }
  if (r.dryRun) {
    out.push('Dry run: nothing was written.');
  } else if (!r.written) {
    out.push(
      'Nothing was written because some rows are invalid. Fix them, or pass --allow-partial to import the valid rows.',
    );
  }
  return out.join('\n');
}

// One line for logs.
export function verseImportSummaryLine(
  file: string,
  r: VerseImportReport,
): string {
  return (
    `verses:import file=${file} rows=${r.rows} created=${r.created.length} ` +
    `updated=${r.updated.length} unchanged=${r.unchanged.length} ` +
    `skipped=${r.skipped.length} invalid=${r.invalid.length} ` +
    `dryRun=${r.dryRun} written=${r.written}`
  );
}

export interface VerseImportArgs {
  file?: string;
  dryRun: boolean;
  allowPartial: boolean;
  help: boolean;
}

export const VERSE_IMPORT_USAGE = `Usage: npm run verses:import -- --file <path.csv> [--dry-run] [--allow-partial]

CSV header: ref,text,thought,themes,seasons (ref and text required; any order).
  ref      John 3:16, Psalm 23:1-3, 1 Cor 13:4-7 or USFM JHN.3.16
  themes   separated by | or ; (from the fixed theme list)
  seasons  separated by | or ; (advent, easter, new-year)
New verses are DRAFT. A DRAFT with the same reference is updated; a reviewed
verse (APPROVED or RETIRED) is skipped, never overwritten. If any row is
invalid nothing is written, unless --allow-partial.`;

// Reads argv; throws VerseImportError on unknown flags.
export function parseVerseImportArgs(argv: string[]): VerseImportArgs {
  const args: VerseImportArgs = {
    dryRun: false,
    allowPartial: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--allow-partial') args.allowPartial = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--file') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) {
        throw new VerseImportError('--file needs a path.');
      }
      args.file = v;
    } else if (a.startsWith('--file=')) args.file = a.slice('--file='.length);
    else throw new VerseImportError(`Unknown option "${a}".`);
  }
  return args;
}

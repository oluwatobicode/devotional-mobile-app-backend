// youtube title → title, event, preacher, series key

export interface CleanedTitle {
  title: string;
  preacher?: string;
  event?: string;
  part?: number;
  seriesKey?: string;
}

const SMALL_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'but',
  'or',
  'nor',
  'for',
  'of',
  'in',
  'on',
  'at',
  'to',
  'by',
  'into',
  'out',
  'with',
  'as',
  'from',
  'vs',
  'via',
  'per',
]);

const ACRONYMS = new Set([
  'CCI',
  'PH',
  'WOFBEC',
  'USA',
  'UK',
  'UAE',
  'DC',
  'TV',
  'KJV',
  'NKJV',
  'NIV',
  'Q&A',
  'FAQ',
  'II',
  'III',
  'IV',
  'VI',
  'VII',
  'VIII',
  'IX',
  'XI',
  'XII',
]);

const HONORIFIC =
  /^(apostle|pastor|pst\.?|rev(erend)?\.?|bishop|dr\.?|evangelist|prophet(ess)?|minister|elder|deacon(ess)?|bro(ther)?\.?|sis(ter)?\.?|mr\.?|mrs\.?|ms\.?)\s/i;

const PART = /\b(?:part|pt\.?)\s*(\d+|[ivx]+)\b/i;

const ROMAN: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
};

export function cleanTitle(raw: string): CleanedTitle {
  const parts = raw
    .split(/[|｜]+/)
    .map(tidy)
    .filter((p) => p.length > 0);

  if (parts.length === 0) return { title: fallbackTitle(raw) };

  const [first, ...rest] = parts;
  let preacher: string | undefined;
  let event: string | undefined;

  if (rest.length >= 2) {
    preacher = rest[rest.length - 1];
    event = rest[0];
  } else if (rest.length === 1) {
    if (HONORIFIC.test(rest[0])) preacher = rest[0];
    else event = rest[0];
  }

  const title = toTitleCase(first);
  const result: CleanedTitle = { title };
  if (preacher) result.preacher = toTitleCase(preacher);
  if (event) result.event = toTitleCase(event);

  const partMatch = PART.exec(title);
  if (partMatch) {
    const n = parsePartNumber(partMatch[1]);
    if (n !== undefined) {
      result.part = n;
      const base = title
        .slice(0, partMatch.index)
        .replace(/[\s:,\-–—]+$/, '')
        .trim();
      if (!result.event && base) result.seriesKey = base;
    }
  }
  if (result.event) result.seriesKey = result.event;

  return result;
}

// fallback so a sermon never has an empty title
function fallbackTitle(raw: string): string {
  const plain = raw
    .replace(/[#|｜]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || raw;
}

// Removes hashtags and squashes spaces.
function tidy(text: string): string {
  return text
    .replace(/(^|\s)#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parsePartNumber(text: string): number | undefined {
  if (/^\d+$/.test(text)) return Number(text);
  return ROMAN[text.toLowerCase()];
}

// Title Case for ALL CAPS text; text that already has lower case is kept.
export function toTitleCase(text: string): string {
  if (/\p{Ll}/u.test(text)) return text;

  const words = text.split(' ');
  return words
    .map((word, i) => {
      const prev = words[i - 1];
      const boundary =
        i === 0 ||
        i === words.length - 1 ||
        /[:?!—–-]$/.test(prev ?? '') ||
        /:$/.test(word) ||
        /^[("'“‘]/.test(word);
      return caseWord(word, boundary);
    })
    .join(' ');
}

function caseWord(word: string, boundary: boolean): string {
  const m = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u.exec(word);
  if (!m) return word;
  const [, lead, core, trail] = m;
  if (!core) return word;

  if (ACRONYMS.has(core.toUpperCase())) return lead + core + trail;
  if (!boundary && SMALL_WORDS.has(core.toLowerCase())) {
    return lead + core.toLowerCase() + trail;
  }

  const cased = core
    .split('-')
    .map((piece) =>
      ACRONYMS.has(piece.toUpperCase()) ? piece : capitalise(piece),
    )
    .join('-');
  return lead + cased + trail;
}

function capitalise(piece: string): string {
  const lower = piece.toLowerCase();
  if (/^\p{N}/u.test(lower)) return lower;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

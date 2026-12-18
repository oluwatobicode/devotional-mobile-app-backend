import type { BibleVerse } from '../../types/bible.types';

// youversion passage html (format=html) → plain verses, in one linear pass

// longer html is refused by the provider (BIBLE_UNAVAILABLE)
export const MAX_PASSAGE_HTML_LENGTH = 1_000_000;
// section headings, in case a version sends them despite include_headings=false
const HEADING_CLASSES = new Set(['s', 'ms', 'mr', 'r', 'sr', 'sp', 'cl', 'qa']);
// elements whose bodies are never text
const RAW_TEXT = new Set(['script', 'style']);
const BLOCK = new Set(['div', 'p', 'br']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code =
        ref[1] === 'x' || ref[1] === 'X'
          ? parseInt(ref.slice(2), 16)
          : parseInt(ref.slice(1), 10);
      const surrogate = code >= 0xd800 && code <= 0xdfff;
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !surrogate
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

function tidy(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/ ([”,;:!?)])/g, '$1')
    .trim();
}

// Verse numbers from a marker like "16" or "17-18".
function parseLabel(label: string): Pick<BibleVerse, 'number' | 'endNumber'> {
  const nums = label.match(/\d+/g)?.map(Number) ?? [];
  const number = nums[0] ?? 0;
  const last = nums[nums.length - 1] ?? number;
  return last > number ? { number, endNumber: last } : { number };
}

interface Tag {
  name: string;
  closing: boolean;
  raw: string;
}

// Index just past the tag's ">" (quotes respected), or -1 when it never closes.
function tagEnd(html: string, start: number): number {
  for (let i = start + 1; i < html.length; i++) {
    const c = html[i];
    if (c === '>') return i + 1;
    if (c === '"' || c === "'") {
      const close = html.indexOf(c, i + 1);
      if (close < 0) return -1;
      i = close;
    }
  }
  return -1;
}

function attr(raw: string, name: string): string | undefined {
  const m = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    'i',
  ).exec(raw);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

function classes(raw: string): string[] {
  return (attr(raw, 'class') ?? '').split(/\s+/).filter(Boolean);
}

// Text and tags in order; comments, script and style bodies and an unclosed tail dropped.
function* tokens(html: string): Generator<string | Tag> {
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      yield html.slice(i);
      return;
    }
    if (lt > i) yield html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      if (close < 0) return;
      i = close + 3;
      continue;
    }
    const head = /^<(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(lt, lt + 64));
    const markup = head || /^<[!?/]/.test(html.slice(lt, lt + 2));
    if (!markup) {
      yield '<';
      i = lt + 1;
      continue;
    }
    const end = tagEnd(html, lt);
    if (end < 0) return;
    i = end;
    if (!head) continue;
    const tag: Tag = {
      name: head[2].toLowerCase(),
      closing: head[1] === '/',
      raw: html.slice(lt, end),
    };
    if (!tag.closing && RAW_TEXT.has(tag.name)) {
      const close = lower.indexOf(`</${tag.name}`, end);
      if (close < 0) return;
      const after = tagEnd(html, close);
      if (after < 0) return;
      i = after;
      continue;
    }
    yield tag;
  }
}

function isHeading(tag: Tag): boolean {
  return classes(tag.raw).some((c) =>
    HEADING_CLASSES.has(c.replace(/\d+$/, '')),
  );
}

export function versesFromHtml(input: string): BibleVerse[] {
  // NUL is never text; dropped so it can't reach the reader
  const html = input.replaceAll('\u0000', '');
  const verses: BibleVerse[] = [];
  let label: string | undefined;
  let text = '';
  // div depth inside a heading; inLabel inside a verse-label span
  let headingDepth = 0;
  let inLabel = false;

  const flush = () => {
    if (label === undefined) return;
    const nums = parseLabel(label);
    const clean = tidy(decodeEntities(text));
    if (!nums.number || !clean) return;
    const prev = verses[verses.length - 1];
    if (prev && prev.number === nums.number)
      prev.text = `${prev.text} ${clean}`;
    else verses.push({ ...nums, text: clean });
  };

  for (const token of tokens(html)) {
    if (typeof token === 'string') {
      if (!headingDepth && !inLabel) text += token;
      continue;
    }
    const { name, closing } = token;
    if (headingDepth) {
      if (name === 'div') headingDepth += closing ? -1 : 1;
      if (!headingDepth) text += ' ';
      continue;
    }
    if (inLabel) {
      if (name === 'span' && closing) inLabel = false;
      continue;
    }
    if (name === 'div' && !closing && isHeading(token)) {
      headingDepth = 1;
      continue;
    }
    if (name === 'span' && !closing) {
      const cls = classes(token.raw);
      if (cls.includes('yv-vlbl')) {
        inLabel = true;
        continue;
      }
      const v = cls.includes('yv-v') ? attr(token.raw, 'v') : undefined;
      if (v !== undefined) {
        flush();
        label = v;
        text = '';
        continue;
      }
    }
    if (BLOCK.has(name)) text += ' ';
  }
  flush();
  return verses;
}

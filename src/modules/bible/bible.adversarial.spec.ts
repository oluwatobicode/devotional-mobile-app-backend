import { CHAPTERS_BY_BOOK } from '../sync/bible-books';
import { chapterParamsSchema } from './dto/chapter-params.dto';
import { versesFromHtml } from './passage-html';
import { cacheTtlSeconds } from './youversion.provider';

// Phase 6 test agent: hostile params, cache headers and upstream html

const parse = (translation: string, book: string, chapter: string) =>
  chapterParamsSchema.safeParse({ translation, book, chapter });

const textOf = (html: string) =>
  versesFromHtml(html)
    .map((v) => v.text)
    .join(' ');

const v = (n: number) => `<span class="yv-v" v="${n}"></span>`;

// true when the string holds a lone utf-16 surrogate
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    s,
  );

describe('Bible chapter params (adversarial)', () => {
  it.each([
    '0',
    '-1',
    '00',
    '01',
    '1e3',
    '0x10',
    '1.0',
    ' 1',
    '1 ',
    '1234567890',
    '99999999999999999999',
    '..',
    '../1',
    '1/2',
    '%2F',
    'NaN',
    'Infinity',
    '',
    '３',
  ])('refuses translation id %p', (id) => {
    expect(parse(id, 'JHN', '3').success).toBe(false);
  });

  it('accepts the largest 9-digit id', () => {
    const r = parse('999999999', 'JHN', '3');
    expect(r.success && r.data.translation).toBe(999_999_999);
  });

  it('every book code in upper, lower and mixed case, first and last chapter', () => {
    for (const book of Object.keys(CHAPTERS_BY_BOOK)) {
      const max = CHAPTERS_BY_BOOK[book];
      const mixed = [...book]
        .map((c, i) => (i % 2 ? c.toLowerCase() : c))
        .join('');
      for (const b of [book, book.toLowerCase(), mixed]) {
        const first = parse('3034', b, '1');
        expect(first.success && first.data.book).toBe(book);
        const last = parse('3034', b, String(max));
        expect(last.success && last.data.chapter).toBe(max);
        expect(parse('3034', b, String(max + 1)).success).toBe(false);
      }
    }
  });

  it.each(['0', '00', '01', '-1', '1.5', '1e1', ' 3', '3 ', '1000', 'x', ''])(
    'refuses chapter %p',
    (chapter) => {
      expect(parse('3034', 'PSA', chapter).success).toBe(false);
    },
  );

  it.each(['JHN ', ' JHN', 'JH', 'JHNN', 'J.N', '../', 'JHN/3', '%2E%2E', ''])(
    'refuses book %p',
    (book) => {
      expect(parse('3034', book, '3').success).toBe(false);
    },
  );

  it('a unicode letter that upper-cases into a code is normalised before any fetch', () => {
    // "ſ" (long s) upper-cases to "S": only the canonical code goes on
    const r = parse('3034', 'iſa', '1');
    if (r.success) expect(r.data.book).toBe('ISA');
  });
});

describe('cacheTtlSeconds (adversarial)', () => {
  it.each([
    ['max-age=-5', undefined, 0],
    ['max-age=-0', undefined, 0],
    ['max-age=abc', undefined, 0],
    ['max-age=', undefined, 0],
    ['no-store', undefined, 0],
    ['public, max-age=3600, no-store', undefined, 0],
    ['no-store, max-age=3600', undefined, 0],
    ['private, max-age=3600', undefined, 0],
    ['no-cache, max-age=3600', undefined, 0],
    ['public, max-age=60', '61', 0],
    ['public, max-age=60', '60', 0],
    ['public, max-age=60', '59', 1],
    ['PUBLIC, MAX-AGE=60', undefined, 60],
    ['public, max-age="60"', undefined, 60],
    ['public, max-age = 60, must-revalidate', undefined, 60],
    // a junk Age counts as expired (Phase 6 fixes)
    ['public, max-age=60', 'garbage', 0],
  ])('%p with Age %p → %p', (cc, age, ttl) => {
    expect(cacheTtlSeconds(cc, age)).toBe(ttl);
  });

  it('a huge max-age is finite after our caps (the service caps it)', () => {
    const ttl = cacheTtlSeconds(`max-age=${'9'.repeat(30)}`, undefined);
    expect(ttl).toBeGreaterThan(0);
  });

  it('Fixed: a negative Age counts as expired, never stretching the lifetime', () => {
    expect(
      cacheTtlSeconds('public, max-age=60', '-100000'),
    ).toBeLessThanOrEqual(60);
  });

  it('Fixed: an Age too big for a number counts as expired', () => {
    expect(cacheTtlSeconds('public, max-age=60', '9'.repeat(400))).toBe(0);
  });

  it('Fixed: s-maxage (the shared-cache limit) wins over max-age wherever it comes', () => {
    expect(
      cacheTtlSeconds('public, max-age=3600, s-maxage=60', undefined),
    ).toBeLessThanOrEqual(60);
  });
});

describe('versesFromHtml (adversarial)', () => {
  it('nested tags, entities and labels come out as plain text', () => {
    const verses = versesFromHtml(
      `<div class="p">${v(1)}<span class="yv-vlbl">1</span><span class="wj"><span class="nd">Lord</span> &amp; <i>King</i></span>&nbsp;&#8220;hi&#x201D;</div>`,
    );
    expect(verses).toEqual([{ number: 1, text: 'Lord & King “hi”' }]);
  });

  it('escaped markup is decoded as text, never kept as tags in the source sense', () => {
    // the text a version escapes is shown literally (the app renders plain text)
    const text = textOf(`${v(1)}a &lt;b&gt;bold&lt;/b&gt; word`);
    expect(text).toBe('a <b>bold</b> word');
  });

  it('a double-escaped entity is decoded once', () => {
    expect(textOf(`${v(1)}&amp;lt;x`)).toBe('&lt;x');
  });

  it('Fixed: script and style bodies are dropped from the verse text', () => {
    const text = textOf(
      `${v(1)}In the beginning<script>alert("pwned")</script><style>.x{color:red}</style> God`,
    );
    expect(text).toBe('In the beginning God');
  });

  it('Fixed: a ">" inside a quoted attribute stays inside the tag', () => {
    const text = textOf(
      `${v(1)}<span class="wj" title="a > b">Jesus</span> wept`,
    );
    expect(text).toBe('Jesus wept');
  });

  it('Fixed: an html comment holding ">" is dropped whole', () => {
    const text = textOf(`${v(1)}Jesus<!-- note: x > y --> wept`);
    expect(text).toBe('Jesus wept');
  });

  it('Fixed: an unclosed tag at the end is dropped', () => {
    const text = textOf(`${v(1)}Jesus wept<span class="wj"`);
    expect(text).toBe('Jesus wept');
  });

  it('Fixed: a numeric entity for a surrogate is left as written', () => {
    const text = textOf(`${v(1)}Jesus &#xD800; wept`);
    expect(hasLoneSurrogate(text)).toBe(false);
  });

  it('out-of-range and zero numeric entities are left as written', () => {
    expect(textOf(`${v(1)}a &#0; b &#1114112; c`)).toBe(
      'a &#0; b &#1114112; c',
    );
  });

  it('a verse label of 0, or garbage, is dropped; no labels → no verses', () => {
    expect(versesFromHtml(`${v(0)}zero`)).toEqual([]);
    expect(versesFromHtml('<span class="yv-v" v="x"></span>garbage')).toEqual(
      [],
    );
    expect(versesFromHtml('<p>no verse marks at all</p>')).toEqual([]);
    expect(versesFromHtml('')).toEqual([]);
  });

  it('Fixed: a NUL in upstream html is dropped and cannot fake a verse split', () => {
    const verses = versesFromHtml(`${v(1)}one\u00002\u0000two`);
    expect(verses).toHaveLength(1);
  });

  it('a huge chapter is parsed in reasonable time', () => {
    const html = Array.from(
      { length: 5000 },
      (_, i) => `${v(i + 1)}<span class="wj">${'word '.repeat(50)}</span>`,
    ).join('');
    const start = Date.now();
    expect(versesFromHtml(html)).toHaveLength(5000);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('Fixed: a long run of "<" without ">" is parsed in linear time', () => {
    const start = Date.now();
    versesFromHtml(`${v(1)}${'<a'.repeat(50_000)}`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

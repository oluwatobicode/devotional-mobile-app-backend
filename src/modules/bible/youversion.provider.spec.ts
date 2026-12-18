import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { AppException } from '../../common/errors/app.exception';
import { env } from '../../config/env.validation';
import { MAX_PASSAGE_HTML_LENGTH } from './passage-html';
import { cacheTtlSeconds, YouVersionProvider } from './youversion.provider';

type GetCall = [
  string,
  { params: Record<string, unknown>; headers: Record<string, string> },
];
type Reply = { data: unknown; headers: Record<string, string> };
type GetSpy = jest.SpyInstance<Promise<Reply>, GetCall>;

// lets tests drive the provider's axios instance with no retry delay
class TestProvider extends YouVersionProvider {
  constructor() {
    super();
    this.retryDelayMs = 0;
  }
  get httpGet(): GetSpy {
    const http = (
      this as unknown as { http: { get: (...a: GetCall) => Promise<Reply> } }
    ).http;
    return jest.spyOn(http, 'get');
  }
}

const KEY = 'yv-secret-test-key';
const PUBLIC_DAY = { 'cache-control': 'public, max-age=86400', age: '10' };
const ok = (body: unknown, headers: Record<string, string> = PUBLIC_DAY) => ({
  data: typeof body === 'string' ? body : JSON.stringify(body),
  headers,
});

const httpError = (status: number, code?: string) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    code ?? String(status),
    { headers: new AxiosHeaders({ 'X-YVP-App-Key': KEY }) },
    undefined,
    status
      ? {
          status,
          statusText: '',
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: status === 429 ? 'Rate limit exceeded.' : '{"message":"x"}',
        }
      : undefined,
  );

const CHAPTER_HTML =
  '<div><div class="p"><span class="yv-v" v="1"></span><span class="yv-vlbl">1</span>In the beginning was the Word.</div>' +
  '<div class="p"><span class="yv-v" v="2"></span><span class="yv-vlbl">2</span>He was with God in the beginning.</div></div>';

async function errorOf(p: Promise<unknown>): Promise<AppException> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AppException) return err;
    throw err;
  }
  throw new Error('expected an AppException');
}

describe('cacheTtlSeconds', () => {
  it.each([
    ['public, max-age=86400', undefined, 86_400],
    ['public, max-age=3600', '1', 3_599],
    ['public, s-maxage=600', '0', 600],
    ['public, max-age=60', '120', 0],
    ['private, max-age=3600', undefined, 0],
    ['no-store', undefined, 0],
    ['no-cache, max-age=60', undefined, 0],
    ['public', undefined, 0],
    [undefined, undefined, 0],
    // a junk Age counts as expired (Phase 6 fixes)
    ['public, max-age=100', 'junk', 0],
    ['public, max-age=100', '-5', 0],
    ['public, max-age=3600, s-maxage=60', undefined, 60],
  ])('%s (age %s) → %i', (cc, age, ttl) => {
    expect(cacheTtlSeconds(cc, age)).toBe(ttl);
  });
});

describe('YouVersionProvider', () => {
  const original = env.YOUVERSION_APP_KEY;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    env.YOUVERSION_APP_KEY = KEY;
  });
  afterEach(() => {
    env.YOUVERSION_APP_KEY = original;
    jest.restoreAllMocks();
  });

  it('is not configured without a key, and calls nothing', async () => {
    env.YOUVERSION_APP_KEY = undefined;
    const provider = new TestProvider();
    const get = provider.httpGet;
    expect(provider.isConfigured()).toBe(false);
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.getStatus()).toBe(503);
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(get).not.toHaveBeenCalled();
  });

  it('sends the key in X-YVP-App-Key and maps a chapter to verses', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockResolvedValue(
      ok({ id: 'JHN.1', content: CHAPTER_HTML, reference: 'John 1' }),
    );
    const res = await provider.getChapter(3034, 'JHN', 1);
    expect(res).toEqual({
      data: {
        reference: 'John 1',
        verses: [
          { number: 1, text: 'In the beginning was the Word.' },
          { number: 2, text: 'He was with God in the beginning.' },
        ],
      },
      ttlSeconds: 86_390,
    });
    const [path, opts] = get.mock.calls[0];
    expect(path).toBe('bibles/3034/passages/JHN.1');
    expect(opts.headers['X-YVP-App-Key']).toBe(KEY);
    expect(opts.params).toEqual({
      format: 'html',
      include_headings: false,
      include_notes: false,
    });
  });

  it('maps a Bible version and keeps attribution fields', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(
      ok({
        id: 111,
        abbreviation: 'NIV11',
        localized_abbreviation: 'NIV',
        title: 'New International Version 2011',
        localized_title: 'New International Version',
        language_tag: 'en',
        copyright: 'Copyright © Biblica',
        promotional_content: 'About Biblica',
        books: ['GEN', 'JHN'],
        publisher_name: 'Biblica',
      }),
    );
    const res = await provider.getBible(111);
    expect(res.data).toMatchObject({
      id: 111,
      localized_abbreviation: 'NIV',
      copyright: 'Copyright © Biblica',
      books: ['GEN', 'JHN'],
    });
    expect(res.ttlSeconds).toBe(86_390);
  });

  it('lists English Bibles across pages; ttl is the shortest page', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet
      .mockResolvedValueOnce(
        ok(
          { data: [{ id: 1, abbreviation: 'A' }], next_page_token: 'p2' },
          { 'cache-control': 'public, max-age=3600' },
        ),
      )
      .mockResolvedValueOnce(
        ok(
          { data: [{ id: 2, abbreviation: 'B' }], next_page_token: null },
          { 'cache-control': 'public, max-age=600' },
        ),
      );
    const res = await provider.listBibles('en');
    expect(res.data.map((b) => b.id)).toEqual([1, 2]);
    expect(res.ttlSeconds).toBe(600);
    expect(get.mock.calls[0][1].params).toMatchObject({
      'language_ranges[]': 'en',
      page_size: 99,
    });
    expect(get.mock.calls[1][1].params).toMatchObject({ page_token: 'p2' });
  });

  it('a response with no max-age is not cacheable (ttl 0)', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(
      ok({ id: 'JHN.1', content: CHAPTER_HTML }, {}),
    );
    const res = await provider.getChapter(3034, 'JHN', 1);
    expect(res.ttlSeconds).toBe(0);
    expect(res.data.reference).toBeUndefined();
  });

  it('404 on a passage → 404 CHAPTER_NOT_FOUND, not retried', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(httpError(404));
    const err = await errorOf(provider.getChapter(3034, 'JHN', 99));
    expect(err.getStatus()).toBe(404);
    expect(err.error.code).toBe('CHAPTER_NOT_FOUND');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('404 on a version → TRANSLATION_NOT_FOUND', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockRejectedValue(httpError(404));
    const err = await errorOf(provider.getBible(999));
    expect(err.error.code).toBe('TRANSLATION_NOT_FOUND');
  });

  it('403 (licence not accepted) → 404 TRANSLATION_NOT_FOUND', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockRejectedValue(httpError(403));
    const err = await errorOf(provider.getChapter(1, 'JHN', 3));
    expect(err.getStatus()).toBe(404);
    expect(err.error.code).toBe('TRANSLATION_NOT_FOUND');
  });

  it.each([500, 502, 503, 504])(
    '%i is retried once, then 503 BIBLE_UNAVAILABLE',
    async (status) => {
      const provider = new TestProvider();
      const get = provider.httpGet.mockRejectedValue(httpError(status));
      const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
      expect(err.getStatus()).toBe(503);
      expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
      expect(err.reason).toBe(
        `YouVersion bibles/3034/passages/JHN.3 failed (HTTP ${status})`,
      );
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  it('a 503 then a good answer succeeds', async () => {
    const provider = new TestProvider();
    provider.httpGet
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValueOnce(ok({ id: 'JHN.1', content: CHAPTER_HTML }));
    const res = await provider.getChapter(3034, 'JHN', 1);
    expect(res.data.verses).toHaveLength(2);
  });

  it.each([401, 429])('%i → BIBLE_UNAVAILABLE, not retried', async (status) => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(httpError(status));
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a timeout → BIBLE_UNAVAILABLE, not retried', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(
      httpError(0, 'ECONNABORTED'),
    );
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(err.reason).toContain('(timeout)');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a network error is retried once', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(new Error('ECONNRESET'));
    const err = await errorOf(provider.getBible(3034));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('bad JSON → BIBLE_UNAVAILABLE', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(ok('<html>oops</html>'));
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
  });

  it('JSON of the wrong shape → BIBLE_UNAVAILABLE', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(ok({ data: 'nope' }));
    const err = await errorOf(provider.listBibles('en'));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(err.reason).toBe('YouVersion bibles sent an unexpected shape');
  });

  it('a chapter whose html has no verses → BIBLE_UNAVAILABLE', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(
      ok({ id: 'JHN.3', content: '<div>no markers</div>' }),
    );
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
  });

  it('chapter html over 1 MB → BIBLE_UNAVAILABLE, not parsed', async () => {
    const provider = new TestProvider();
    const html = CHAPTER_HTML + ' '.repeat(MAX_PASSAGE_HTML_LENGTH);
    provider.httpGet.mockResolvedValue(ok({ id: 'JHN.1', content: html }));
    const err = await errorOf(provider.getChapter(3034, 'JHN', 1));
    expect(err.error.code).toBe('BIBLE_UNAVAILABLE');
    expect(err.reason).toBe('YouVersion passage JHN.1 html is too long');
  });

  it('a repeating page token stops paging, and ids are listed once', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockResolvedValue(
      ok({ data: [{ id: 1 }, { id: 1 }], next_page_token: 'again' }),
    );
    const res = await provider.listBibles('en');
    expect(res.data.map((b) => b.id)).toEqual([1]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('never logs the key or puts it in the reason, and warns nothing itself', async () => {
    const debug = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);
    const provider = new TestProvider();
    provider.httpGet.mockRejectedValue(httpError(502));
    const err = await errorOf(provider.getChapter(3034, 'JHN', 3));
    expect(err.reason).not.toContain(KEY);
    expect(warn).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalled();
    for (const call of debug.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(KEY);
    }
  });
});

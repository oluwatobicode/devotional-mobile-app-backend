import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { env } from '../../config/env.validation';
import { buildSermonRows, skipReason } from './sermon-sync.rules';
import { etagMatches } from './sermons.controller';
import { cleanTitle } from './title-cleaner';
import { YoutubeProvider, type YoutubeVideo } from './youtube.provider';

const video = (over: Partial<YoutubeVideo> = {}): YoutubeVideo => ({
  id: 'vid1',
  title: 'THE GRACE MESSAGE | APOSTLE EMMANUEL IREN',
  description: '',
  publishedAt: '2026-11-30T18:00:00Z',
  durationSec: 3587,
  privacyStatus: 'public',
  embeddable: true,
  liveBroadcastContent: 'none',
  ...over,
});

describe('etagMatches (If-None-Match)', () => {
  const tag = '"abc123"';

  it.each([
    ['"abc123"', true],
    ['W/"abc123"', true],
    ['  "abc123"  ', true],
    ['"x", "abc123"', true],
    ['"x","abc123","y"', true],
    ['"x", W/"abc123"', true],
    ['*', true],
    ['"x", *', true],
    ['"x", "y"', false],
    ['abc123', false],
    ['"abc1234"', false],
    ['"ABC123"', false],
    ['', false],
    [',,,', false],
  ])('%j → %s', (header, expected) => {
    expect(etagMatches(header, tag)).toBe(expected);
  });

  it('undefined header never matches', () => {
    expect(etagMatches(undefined, tag)).toBe(false);
  });

  it('copes with a very long header list', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `"t${i}"`).join(', ');
    expect(etagMatches(many, tag)).toBe(false);
    expect(etagMatches(`${many}, ${tag}`, tag)).toBe(true);
  });
});

describe('Shorts rule: boundaries and spelling', () => {
  it('exactly 60 s is a sermon; 59 s is a Short', () => {
    expect(skipReason(video({ durationSec: 60 }))).toBeNull();
    expect(skipReason(video({ durationSec: 59 }))).toBe('short');
  });

  it.each(['#shorts', '#Shorts', '#SHORTS', '#ShOrTs', 'clip #shorts.'])(
    '%s in the title is a Short',
    (tag) => {
      expect(
        skipReason(video({ title: `GRACE ${tag}`, durationSec: 90 })),
      ).toBe('short');
    },
  );

  it.each(['#shortsfeed', '#short', 'shorts', 'SHORTS OF GRACE'])(
    '%s alone is not the #shorts tag',
    (text) => {
      expect(skipReason(video({ title: `GRACE ${text}` }))).toBeNull();
    },
  );
});

describe('cleanTitle: unusual titles', () => {
  it('a title with no "|" is all title', () => {
    expect(cleanTitle('THE POWER OF GRACE')).toEqual({
      title: 'The Power of Grace',
    });
  });

  it('keeps emoji and non-Latin letters', () => {
    expect(
      cleanTitle('🔥 FIRE ON THE ALTAR 🔥 | APOSTLE EMMANUEL IREN'),
    ).toEqual({
      title: '🔥 Fire on the Altar 🔥',
      preacher: 'Apostle Emmanuel Iren',
    });
    expect(cleanTitle('LA FOI QUI ÉLÈVE').title).toBe('La Foi Qui Élève');
    expect(cleanTitle('Ìgbàgbọ́ | Pastor Tolu').title).toBe('Ìgbàgbọ́');
  });

  it('uses the full-width bar as a separator', () => {
    expect(cleanTitle('GRACE ｜ APOSTLE EMMANUEL IREN')).toEqual({
      title: 'Grace',
      preacher: 'Apostle Emmanuel Iren',
    });
  });

  it('a title of only hashtags never becomes an empty title', () => {
    expect(cleanTitle('#Grace #Faith').title).toBe('Grace Faith');
    const { rows } = buildSermonRows([video({ title: '#Grace #Faith' })]);
    expect(rows[0].title).toBe('Grace Faith');
  });

  it.each([
    ['#Grace | #Faith', 'Grace Faith'],
    ['  #ONE   #TWO  ', 'ONE TWO'],
    ['| #shorts |', 'shorts'],
    ['|||', '|||'],
    ['#', '#'],
  ])('only hashtags or separators: %j → %j', (raw, title) => {
    expect(cleanTitle(raw).title).toBe(title);
  });
});

describe('YoutubeProvider: errors in the middle of paging', () => {
  type GetCall = [string, { params: Record<string, unknown> }];
  const original = { ...env };

  const httpError = (status: number) =>
    new AxiosError(
      `Request failed with status code ${status}`,
      String(status),
      undefined,
      undefined,
      {
        status,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
      },
    );

  class TestProvider extends YoutubeProvider {
    constructor() {
      super();
      this.retryDelayMs = 0;
    }
    get httpGet(): jest.SpyInstance<Promise<{ data: unknown }>, GetCall> {
      const http = (
        this as unknown as {
          http: { get: (...a: GetCall) => Promise<{ data: unknown }> };
        }
      ).http;
      return jest.spyOn(http, 'get');
    }
  }

  const page = (ids: string[], next?: string) => ({
    data: {
      nextPageToken: next,
      items: ids.map((videoId) => ({
        contentDetails: { videoId },
        snippet: { title: videoId },
      })),
    },
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    env.YOUTUBE_API_KEY = 'k';
    env.YOUTUBE_PLAYLIST_ID = 'PL';
  });
  afterEach(() => {
    env.YOUTUBE_API_KEY = original.YOUTUBE_API_KEY;
    env.YOUTUBE_PLAYLIST_ID = original.YOUTUBE_PLAYLIST_ID;
    jest.restoreAllMocks();
  });

  it('a 4xx on page 2 rejects instead of returning page 1 alone', async () => {
    const provider = new TestProvider();
    provider.httpGet
      .mockResolvedValueOnce(page(['a', 'b'], 'p2'))
      .mockRejectedValueOnce(httpError(403));
    await expect(provider.listPlaylistItems('PL')).rejects.toThrow('HTTP 403');
  });

  it('a 5xx on page 2 that never recovers rejects after the retries', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet
      .mockResolvedValueOnce(page(['a'], 'p2'))
      .mockRejectedValue(httpError(503));
    await expect(provider.listPlaylistItems('PL')).rejects.toThrow('HTTP 503');
    expect(get).toHaveBeenCalledTimes(1 + 4);
  });

  it('a 5xx on page 2 that recovers returns every page', async () => {
    const provider = new TestProvider();
    provider.httpGet
      .mockResolvedValueOnce(page(['a'], 'p2'))
      .mockRejectedValueOnce(httpError(500))
      .mockResolvedValueOnce(page(['b'], 'p3'))
      .mockResolvedValueOnce(page(['c']));
    const items = await provider.listPlaylistItems('PL');
    expect(items.map((i) => i.videoId)).toEqual(['a', 'b', 'c']);
  });

  it('a page token that never ends stops with an error, not a partial list', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue(page(['a'], 'same-token'));
    await expect(provider.listPlaylistItems('PL')).rejects.toThrow(
      'more than 100 pages',
    );
  });

  it('a videos.list failure on the second batch rejects (no partial details)', async () => {
    const provider = new TestProvider();
    provider.httpGet
      .mockResolvedValueOnce({ data: { items: [] } })
      .mockRejectedValueOnce(httpError(400));
    const ids = Array.from({ length: 60 }, (_, i) => `v${i}`);
    await expect(provider.getVideos(ids)).rejects.toThrow('HTTP 400');
  });

  it('passes duplicate ids across pages through (the sync de-duplicates)', async () => {
    const provider = new TestProvider();
    provider.httpGet
      .mockResolvedValueOnce(page(['a', 'b'], 'p2'))
      .mockResolvedValueOnce(page(['b', 'c']));
    const items = await provider.listPlaylistItems('PL');
    expect(items.map((i) => i.videoId)).toEqual(['a', 'b', 'b', 'c']);
  });
});

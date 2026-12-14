import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { env } from '../../config/env.validation';
import {
  parseIsoDuration,
  YoutubeApiError,
  YoutubeProvider,
} from './youtube.provider';

describe('parseIsoDuration', () => {
  it.each([
    ['PT44M36S', 2676],
    ['PT1H13M1S', 4381],
    ['PT59S', 59],
    ['PT1H', 3600],
    ['P1DT2H', 93_600],
    ['P0D', 0],
    ['nonsense', 0],
    ['', 0],
  ])('%s → %i', (iso, seconds) => {
    expect(parseIsoDuration(iso)).toBe(seconds);
  });
});

type GetCall = [string, { params: Record<string, unknown> }];
type GetSpy = jest.SpyInstance<Promise<{ data: unknown }>, GetCall>;

/** Lets tests drive the provider's axios instance and skip the retry delay. */
class TestProvider extends YoutubeProvider {
  constructor() {
    super();
    this.retryDelayMs = 0;
  }
  get httpGet(): GetSpy {
    const http = (
      this as unknown as {
        http: { get: (...a: GetCall) => Promise<{ data: unknown }> };
      }
    ).http;
    return jest.spyOn(http, 'get');
  }
}

const KEY = 'AIza-secret-test-key';

const httpError = (status: number) =>
  new AxiosError(
    `Request failed with status code ${status} for https://www.googleapis.com/youtube/v3/videos?key=${KEY}`,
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

describe('YoutubeProvider', () => {
  const original = { ...env };
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    env.YOUTUBE_API_KEY = KEY;
    env.YOUTUBE_PLAYLIST_ID = 'PL123';
  });
  afterEach(() => {
    env.YOUTUBE_API_KEY = original.YOUTUBE_API_KEY;
    env.YOUTUBE_PLAYLIST_ID = original.YOUTUBE_PLAYLIST_ID;
    jest.restoreAllMocks();
  });

  it('is not configured without a key', () => {
    env.YOUTUBE_API_KEY = undefined;
    expect(new YoutubeProvider().isConfigured()).toBe(false);
  });

  it('pages through the playlist 50 at a time', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet
      .mockResolvedValueOnce({
        data: {
          nextPageToken: 'p2',
          items: [
            { contentDetails: { videoId: 'a' }, snippet: { title: 'A' } },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            { contentDetails: { videoId: 'b' }, snippet: { title: 'B' } },
          ],
        },
      });

    const items = await provider.listPlaylistItems('PL123');
    expect(items.map((i) => i.videoId)).toEqual(['a', 'b']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0][1]).toMatchObject({
      params: { maxResults: 50, playlistId: 'PL123', key: KEY },
    });
    expect(get.mock.calls[1][1]).toMatchObject({ params: { pageToken: 'p2' } });
  });

  it('asks for videos in batches of 50 with snippet, contentDetails and status', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockResolvedValue({ data: { items: [] } });
    const ids = Array.from({ length: 120 }, (_, i) => `v${i}`);

    await provider.getVideos(ids);
    expect(get).toHaveBeenCalledTimes(3);
    const params = get.mock.calls.map(
      (c) => c[1].params as { id: string; part: string },
    );
    expect(params.map((p) => p.id.split(',').length)).toEqual([50, 50, 20]);
    expect(params[0].part).toBe('snippet,contentDetails,status');
  });

  it('maps a video', async () => {
    const provider = new TestProvider();
    provider.httpGet.mockResolvedValue({
      data: {
        items: [
          {
            id: 'a',
            snippet: {
              title: 'T',
              description: 'D',
              publishedAt: '2026-01-01T00:00:00Z',
              liveBroadcastContent: 'none',
            },
            contentDetails: { duration: 'PT1H' },
            status: { privacyStatus: 'public', embeddable: false },
          },
        ],
      },
    });
    expect(await provider.getVideos(['a'])).toEqual([
      {
        id: 'a',
        title: 'T',
        description: 'D',
        publishedAt: '2026-01-01T00:00:00Z',
        durationSec: 3600,
        privacyStatus: 'public',
        embeddable: false,
        liveBroadcastContent: 'none',
      },
    ]);
  });

  it('retries 5xx and 429, then succeeds', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValueOnce({ data: { items: [] } });
    await expect(provider.getVideos(['a'])).resolves.toEqual([]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('does not retry other 4xx errors', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(httpError(403));
    await expect(provider.getVideos(['a'])).rejects.toBeInstanceOf(
      YoutubeApiError,
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('gives up after 4 attempts with an error that never contains the key', async () => {
    const provider = new TestProvider();
    const get = provider.httpGet.mockRejectedValue(httpError(500));
    const err = (await provider
      .getVideos(['a'])
      .catch((e: unknown) => e)) as Error;
    expect(get).toHaveBeenCalledTimes(4);
    expect(err).toBeInstanceOf(YoutubeApiError);
    expect(err.message).toBe('YouTube videos failed (HTTP 500)');
    expect(JSON.stringify(err)).not.toContain(KEY);
    expect(err.stack ?? '').not.toContain(KEY);
  });
});

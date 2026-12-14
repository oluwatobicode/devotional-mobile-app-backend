import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError, type AxiosInstance } from 'axios';
import { env } from '../../config/env.validation';

export interface PlaylistItem {
  videoId: string;
  title: string;
  privacyStatus?: string;
}

export interface YoutubeVideo {
  id: string;
  title: string;
  description: string;
  publishedAt: string;
  durationSec: number;
  privacyStatus: string;
  embeddable: boolean;
  liveBroadcastContent: string;
}

export class YoutubeApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'YoutubeApiError';
  }
}

const BASE_URL = 'https://www.googleapis.com/youtube/v3';
const PAGE_SIZE = 50;
const TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 4;
const MAX_PAGES = 100;

interface PlaylistItemsResponse {
  nextPageToken?: string;
  items?: Array<{
    snippet?: { title?: string };
    contentDetails?: { videoId?: string };
    status?: { privacyStatus?: string };
  }>;
}

interface VideosResponse {
  items?: Array<{
    id: string;
    snippet?: {
      title?: string;
      description?: string;
      publishedAt?: string;
      liveBroadcastContent?: string;
    };
    contentDetails?: { duration?: string };
    status?: { privacyStatus?: string; embeddable?: boolean };
  }>;
}

@Injectable()
export class YoutubeProvider {
  private readonly logger = new Logger(YoutubeProvider.name);
  private readonly http: AxiosInstance;
  protected retryDelayMs = 1_000;

  constructor() {
    this.http = axios.create({ baseURL: BASE_URL, timeout: TIMEOUT_MS });
  }

  get playlistId(): string | undefined {
    return env.YOUTUBE_PLAYLIST_ID;
  }

  isConfigured(): boolean {
    return Boolean(env.YOUTUBE_API_KEY && env.YOUTUBE_PLAYLIST_ID);
  }

  async listPlaylistItems(playlistId: string): Promise<PlaylistItem[]> {
    const items: PlaylistItem[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.get<PlaylistItemsResponse>('playlistItems', {
        part: 'snippet,contentDetails,status',
        playlistId,
        maxResults: PAGE_SIZE,
        pageToken,
      });
      for (const item of data.items ?? []) {
        const videoId = item.contentDetails?.videoId;
        if (!videoId) continue;
        items.push({
          videoId,
          title: item.snippet?.title ?? '',
          privacyStatus: item.status?.privacyStatus,
        });
      }
      pageToken = data.nextPageToken;
      if (!pageToken) return items;
    }

    throw new YoutubeApiError(
      `YouTube playlistItems has more than ${MAX_PAGES} pages; stopped`,
    );
  }

  async getVideos(ids: string[]): Promise<YoutubeVideo[]> {
    const videos: YoutubeVideo[] = [];
    for (let i = 0; i < ids.length; i += PAGE_SIZE) {
      const batch = ids.slice(i, i + PAGE_SIZE);
      const data = await this.get<VideosResponse>('videos', {
        part: 'snippet,contentDetails,status',
        id: batch.join(','),
        maxResults: PAGE_SIZE,
      });
      for (const v of data.items ?? []) {
        videos.push({
          id: v.id,
          title: v.snippet?.title ?? '',
          description: v.snippet?.description ?? '',
          publishedAt: v.snippet?.publishedAt ?? new Date(0).toISOString(),
          durationSec: parseIsoDuration(v.contentDetails?.duration ?? ''),
          privacyStatus: v.status?.privacyStatus ?? 'public',
          embeddable: v.status?.embeddable ?? true,
          liveBroadcastContent: v.snippet?.liveBroadcastContent ?? 'none',
        });
      }
    }
    return videos;
  }

  private async get<T>(
    endpoint: string,
    params: Record<string, string | number | undefined>,
  ): Promise<T> {
    const key = env.YOUTUBE_API_KEY;
    if (!key) throw new YoutubeApiError('YOUTUBE_API_KEY is not set');

    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.http.get<T>(endpoint, {
          params: { ...params, key },
        });
        return res.data;
      } catch (err) {
        const status = err instanceof AxiosError ? err.response?.status : 0;
        const retryable = !status || status === 429 || status >= 500;

        const message = `YouTube ${endpoint} failed (${status ? `HTTP ${status}` : 'network error'})`;
        if (!retryable || attempt >= MAX_ATTEMPTS) {
          throw new YoutubeApiError(message, status || undefined);
        }
        this.logger.warn(`${message}; retry ${attempt}/${MAX_ATTEMPTS - 1}`);
        await sleep(this.retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseIsoDuration(iso: string): number {
  const m =
    /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      iso,
    );
  if (!m) return 0;
  const [, w, d, h, min, s] = m.map((x) => Number(x ?? 0));
  return Math.round(
    w * 604_800 + d * 86_400 + h * 3_600 + min * 60 + Number(s),
  );
}

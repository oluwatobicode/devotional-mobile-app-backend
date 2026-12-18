import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError, type AxiosInstance } from 'axios';
import { z } from 'zod';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { env } from '../../config/env.validation';
import type { BibleVerse } from '../../types/bible.types';
import { MAX_PASSAGE_HTML_LENGTH, versesFromHtml } from './passage-html';

// youversion platform api; key sent server-side, never logged

const BASE_URL = 'https://api.youversion.com/v1';
const TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 2;
const PAGE_SIZE = 99;
const MAX_PAGES = 5;
const RETRY_STATUSES = new Set([500, 502, 503, 504]);

// An upstream answer plus how long its Cache-Control lets us keep it.
export interface Upstream<T> {
  data: T;
  ttlSeconds: number;
}

const bibleSummarySchema = z.object({
  id: z.number().int().positive(),
  abbreviation: z.string().nullish(),
  localized_abbreviation: z.string().nullish(),
  title: z.string().nullish(),
  localized_title: z.string().nullish(),
  language_tag: z.string().nullish(),
});

const bibleListSchema = z.object({
  data: z.array(bibleSummarySchema),
  next_page_token: z.string().nullish(),
});

const bibleVersionSchema = bibleSummarySchema.extend({
  copyright: z.string().nullish(),
  promotional_content: z.string().nullish(),
  books: z.array(z.string()).nullish(),
});

const passageSchema = z.object({
  id: z.string(),
  content: z.string(),
  reference: z.string().nullish(),
});

export type BibleSummary = z.infer<typeof bibleSummarySchema>;
export type BibleVersion = z.infer<typeof bibleVersionSchema>;
export interface ChapterText {
  reference?: string;
  verses: BibleVerse[];
}

// Seconds a shared cache may keep a response: 0 = don't keep it.
export function cacheTtlSeconds(
  cacheControl: string | undefined,
  age: string | undefined,
): number {
  if (!cacheControl) return 0;
  const directives = cacheControl.toLowerCase();
  if (/\b(no-store|no-cache|private)\b/.test(directives)) return 0;
  // s-maxage is the shared-cache limit (redis is shared), wherever it appears
  const maxAge =
    /(?:^|[\s,])s-maxage\s*=\s*"?(\d+)/.exec(directives) ??
    /(?:^|[\s,])max-age\s*=\s*"?(\d+)/.exec(directives);
  if (!maxAge) return 0;
  const used = ageSeconds(age);
  if (used === undefined) return 0;
  const left = Number(maxAge[1]) - used;
  return left > 0 ? left : 0;
}

// Age as a non-negative integer; anything else means expired (undefined).
function ageSeconds(age: string | undefined): number | undefined {
  if (age === undefined) return 0;
  if (!/^\s*\d+\s*$/.test(age)) return undefined;
  const n = Number(age);
  return Number.isSafeInteger(n) ? n : undefined;
}

type NotFound =
  typeof ERROR.TRANSLATION_NOT_FOUND | typeof ERROR.CHAPTER_NOT_FOUND;

@Injectable()
export class YouVersionProvider {
  private readonly logger = new Logger(YouVersionProvider.name);
  private readonly http: AxiosInstance;
  protected retryDelayMs = 250;

  constructor() {
    this.http = axios.create({
      baseURL: BASE_URL,
      timeout: TIMEOUT_MS,
      responseType: 'text',
      transformResponse: [(raw: unknown) => raw],
    });
  }

  isConfigured(): boolean {
    return Boolean(env.YOUVERSION_APP_KEY);
  }

  // Versions our app key is licensed for in `language`, every page.
  async listBibles(language: string): Promise<Upstream<BibleSummary[]>> {
    const bibles = new Map<number, BibleSummary>();
    const seenTokens = new Set<string>();
    let ttlSeconds = Infinity;
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.get(
        'bibles',
        {
          'language_ranges[]': language,
          page_size: PAGE_SIZE,
          page_token: pageToken,
        },
        bibleListSchema,
        ERROR.TRANSLATION_NOT_FOUND,
      );
      // de-duplicated by id: pages can repeat
      for (const b of res.data.data) if (!bibles.has(b.id)) bibles.set(b.id, b);
      ttlSeconds = Math.min(ttlSeconds, res.ttlSeconds);
      pageToken = res.data.next_page_token ?? undefined;
      if (!pageToken) return { data: [...bibles.values()], ttlSeconds };
      if (seenTokens.has(pageToken)) {
        this.logger.warn('YouVersion bibles repeated a page token');
        return { data: [...bibles.values()], ttlSeconds };
      }
      seenTokens.add(pageToken);
    }
    this.logger.warn(`YouVersion bibles has more than ${MAX_PAGES} pages`);
    return { data: [...bibles.values()], ttlSeconds };
  }

  getBible(id: number): Promise<Upstream<BibleVersion>> {
    return this.get(
      `bibles/${id}`,
      {},
      bibleVersionSchema,
      ERROR.TRANSLATION_NOT_FOUND,
    );
  }

  async getChapter(
    id: number,
    book: string,
    chapter: number,
  ): Promise<Upstream<ChapterText>> {
    const res = await this.get(
      `bibles/${id}/passages/${book}.${chapter}`,
      { format: 'html', include_headings: false, include_notes: false },
      passageSchema,
      ERROR.CHAPTER_NOT_FOUND,
    );
    // a chapter is far smaller; huge html is refused, not parsed
    if (res.data.content.length > MAX_PASSAGE_HTML_LENGTH)
      throw this.unavailable(`passage ${book}.${chapter} html is too long`);
    const verses = versesFromHtml(res.data.content);
    // a chapter with no verses means the html changed shape
    if (!verses.length)
      throw this.unavailable(`passage ${book}.${chapter} had no verses`);
    return {
      data: { reference: res.data.reference ?? undefined, verses },
      ttlSeconds: res.ttlSeconds,
    };
  }

  private async get<S extends z.ZodType>(
    path: string,
    params: Record<string, string | number | boolean | undefined>,
    schema: S,
    notFound: NotFound,
  ): Promise<Upstream<z.output<S>>> {
    const key = env.YOUVERSION_APP_KEY;
    if (!key) throw this.unavailable('YOUVERSION_APP_KEY is not set');

    for (let attempt = 1; ; attempt++) {
      let body: unknown;
      let headers: Record<string, unknown> = {};
      try {
        const res = await this.http.get<string>(path, {
          params,
          headers: { 'X-YVP-App-Key': key, Accept: 'application/json' },
        });
        body = res.data;
        headers = res.headers;
      } catch (err) {
        const axiosErr = err instanceof AxiosError ? err : undefined;
        const status = axiosErr?.response?.status ?? 0;
        const timedOut =
          axiosErr?.code === 'ECONNABORTED' || axiosErr?.code === 'ETIMEDOUT';
        if (status === 404)
          throw new AppException(HttpStatus.NOT_FOUND, notFound);
        // 403: the publisher's licence isn't accepted for this version
        if (status === 403) {
          throw new AppException(
            HttpStatus.NOT_FOUND,
            ERROR.TRANSLATION_NOT_FOUND,
          );
        }
        const what = status
          ? `HTTP ${status}`
          : timedOut
            ? 'timeout'
            : 'network error';
        const retryable = !timedOut && (!status || RETRY_STATUSES.has(status));
        if (!retryable || attempt >= MAX_ATTEMPTS) {
          throw this.unavailable(`${path} failed (${what})`);
        }
        // debug only: the outage itself is warned once a minute by the error filter
        this.logger.debug(`YouVersion ${path} failed (${what}); retrying`);
        await sleep(this.retryDelayMs);
        continue;
      }

      let json: unknown;
      try {
        json = typeof body === 'string' ? JSON.parse(body) : body;
      } catch {
        throw this.unavailable(`${path} sent invalid JSON`);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success)
        throw this.unavailable(`${path} sent an unexpected shape`);
      return {
        data: parsed.data,
        ttlSeconds: cacheTtlSeconds(
          header(headers, 'cache-control'),
          header(headers, 'age'),
        ),
      };
    }
  }

  // not logged here: the error filter warns with the reason, throttled
  private unavailable(reason: string): AppException {
    return new AppException(
      HttpStatus.SERVICE_UNAVAILABLE,
      ERROR.BIBLE_UNAVAILABLE,
      `YouVersion ${reason}`,
    );
  }
}

function header(
  headers: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

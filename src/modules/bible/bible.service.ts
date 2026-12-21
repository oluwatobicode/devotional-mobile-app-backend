import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import type { BibleChapter, BibleTranslation } from '../../types/bible.types';
import { BOOK_NAME_BY_ID } from '../sync/verse-refs';
import { BibleCache, type Cached } from './bible.cache';
import { type BibleVersion, YouVersionProvider } from './youversion.provider';

// translations and chapters from youversion, cached within its cache-control

// English only for launch
export const BIBLE_LANGUAGE = 'en';
const DAY = 24 * 3600;
// our caps; youversion's max-age wins when shorter (see backend.md §11)
export const BIBLE_CACHE_MAX_SECONDS = {
  list: DAY,
  version: DAY,
  chapter: 30 * DAY,
} as const;
const VERSION_FETCH_CONCURRENCY = 5;
// translations we don't offer, by either abbreviation (any case); see backend.md §11
export const HIDDEN_TRANSLATIONS: ReadonlySet<string> = new Set([
  'TPT',
  'TOJB2011',
  'WMB',
  'WMBBE',
]);

export const bibleCacheKeys = {
  list: (language: string) => `bible:v1:list:${language}`,
  version: (id: number) => `bible:v1:version:${id}`,
  chapter: (id: number, book: string, chapter: number) =>
    `bible:v1:chapter:${id}:${book}.${chapter}`,
};

// What we keep of a version: no text, just names and attribution.
interface VersionInfo extends BibleTranslation {
  books: string[] | null;
  // both upstream abbreviations, for the deny-list (absent in older cache entries)
  abbreviations?: string[];
}

@Injectable()
export class BibleService {
  private readonly logger = new Logger(BibleService.name);

  constructor(
    private readonly youversion: YouVersionProvider,
    private readonly cache: BibleCache,
  ) {}

  async translations(): Promise<Cached<BibleTranslation[]>> {
    this.assertConfigured();
    const list = await this.cache.through(
      bibleCacheKeys.list(BIBLE_LANGUAGE),
      BIBLE_CACHE_MAX_SECONDS.list,
      () => this.youversion.listBibles(BIBLE_LANGUAGE),
    );
    const failures: AppException[] = [];
    const versions = await mapLimit(
      list.value.map((b) => b.id),
      VERSION_FETCH_CONCURRENCY,
      (id) =>
        this.version(id)
          .catch(skipNotFound)
          .catch((err: unknown) => {
            if (!isUnavailable(err)) throw err;
            // left out of this answer only; never the key in the reason
            this.logger.warn(
              `Translation ${id} left out of the list: ${err.reason ?? err.error.code}`,
            );
            failures.push(err);
            return null;
          }),
    );
    // every version that could load failed: the whole list is unavailable
    if (failures.length > 0 && versions.every((v) => !v)) throw failures[0];

    // a partial list isn't kept by the phone, so the next call tries again
    let ttlSeconds = failures.length > 0 ? 0 : list.ttlSeconds;
    const translations: BibleTranslation[] = [];
    for (const v of versions) {
      if (!v || !isOffered(v.value)) continue;
      ttlSeconds = Math.min(ttlSeconds, v.ttlSeconds);
      translations.push(toTranslation(v.value));
    }
    translations.sort((a, b) => a.abbreviation.localeCompare(b.abbreviation));
    return { value: translations, ttlSeconds };
  }

  async chapter(
    id: number,
    book: string,
    chapter: number,
  ): Promise<Cached<BibleChapter>> {
    this.assertConfigured();
    // only ids in the (cached) list go upstream: made-up ids can't spend the quota
    const listed = await this.listedIds();
    if (!listed.has(id)) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.TRANSLATION_NOT_FOUND);
    }
    const version = await this.version(id);
    if (!isOffered(version.value)) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.TRANSLATION_NOT_FOUND);
    }
    if (version.value.books && !version.value.books.includes(book)) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.CHAPTER_NOT_FOUND);
    }

    const text = await this.cache.through(
      bibleCacheKeys.chapter(id, book, chapter),
      BIBLE_CACHE_MAX_SECONDS.chapter,
      () => this.youversion.getChapter(id, book, chapter),
    );
    const v = version.value;
    return {
      value: {
        translation: { id: v.id, abbreviation: v.abbreviation, name: v.name },
        book,
        chapter,
        reference:
          text.value.reference ??
          `${BOOK_NAME_BY_ID.get(book) ?? book} ${chapter}`,
        verses: text.value.verses,
        copyright: v.copyright,
      },
      ttlSeconds: Math.min(version.ttlSeconds, text.ttlSeconds),
    };
  }

  // ids in YouVersion's list for our key (the same cached list as translations())
  private async listedIds(): Promise<Set<number>> {
    const list = await this.cache.through(
      bibleCacheKeys.list(BIBLE_LANGUAGE),
      BIBLE_CACHE_MAX_SECONDS.list,
      () => this.youversion.listBibles(BIBLE_LANGUAGE),
    );
    return new Set(list.value.map((b) => b.id));
  }

  private version(id: number): Promise<Cached<VersionInfo>> {
    return this.cache.through(
      bibleCacheKeys.version(id),
      BIBLE_CACHE_MAX_SECONDS.version,
      async () => {
        const res = await this.youversion.getBible(id);
        return { data: toVersionInfo(res.data), ttlSeconds: res.ttlSeconds };
      },
    );
  }

  private assertConfigured(): void {
    if (!this.youversion.isConfigured()) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.BIBLE_UNAVAILABLE,
        'YOUVERSION_APP_KEY is not set',
      );
    }
  }
}

// copyright first, then promotional_content, as YouVersion's SDKs do
export function toVersionInfo(v: BibleVersion): VersionInfo {
  return {
    id: v.id,
    abbreviation:
      v.localized_abbreviation?.trim() ||
      v.abbreviation?.trim() ||
      String(v.id),
    name: v.localized_title?.trim() || v.title?.trim() || String(v.id),
    language: v.language_tag?.trim() || '',
    copyright: v.copyright?.trim() || v.promotional_content?.trim() || '',
    books: v.books ?? null,
    abbreviations: [v.abbreviation, v.localized_abbreviation].filter(
      (a): a is string => !!a,
    ),
  };
}

export function isHidden(abbreviation: string): boolean {
  return HIDDEN_TRANSLATIONS.has(abbreviation.trim().toUpperCase());
}

// English, has the attribution the licence needs, and not hidden
function isOffered(v: VersionInfo): boolean {
  const lang = v.language.toLowerCase();
  const english =
    lang === BIBLE_LANGUAGE || lang.startsWith(`${BIBLE_LANGUAGE}-`);
  const names = [v.abbreviation, ...(v.abbreviations ?? [])];
  return english && v.copyright.length > 0 && !names.some(isHidden);
}

function toTranslation(v: VersionInfo): BibleTranslation {
  return {
    id: v.id,
    abbreviation: v.abbreviation,
    name: v.name,
    language: v.language,
    copyright: v.copyright,
  };
}

function isUnavailable(err: unknown): err is AppException {
  return (
    err instanceof AppException &&
    err.error.code === ERROR.BIBLE_UNAVAILABLE.code
  );
}

function skipNotFound(err: unknown): null {
  if (err instanceof AppException && err.getStatus() === 404) return null;
  throw err;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

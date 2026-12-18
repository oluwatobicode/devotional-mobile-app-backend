import { HttpStatus, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { BibleCache } from './bible.cache';
import { BibleService, isHidden } from './bible.service';
import type { BibleVersion, YouVersionProvider } from './youversion.provider';

// a cache that never hits, so every call reaches the fake provider
class NoCache {
  through<T>(
    _key: string,
    max: number,
    load: () => Promise<{ data: T; ttlSeconds: number }>,
  ) {
    return load().then((r) => ({
      value: r.data,
      ttlSeconds: Math.min(r.ttlSeconds, max),
    }));
  }
}

const version = (over: Partial<BibleVersion>): BibleVersion => ({
  id: 1,
  abbreviation: 'X',
  localized_abbreviation: null,
  title: 'X Bible',
  localized_title: null,
  language_tag: 'en',
  copyright: 'Copyright X',
  promotional_content: null,
  books: ['GEN', 'JHN'],
  ...over,
});

function makeService(versions: BibleVersion[], configured = true) {
  const provider = {
    isConfigured: () => configured,
    listBibles: jest.fn().mockResolvedValue({
      data: versions.map((v) => ({ id: v.id })),
      ttlSeconds: 3_600,
    }),
    getBible: jest.fn((id: number) => {
      const v = versions.find((x) => x.id === id);
      return v
        ? Promise.resolve({ data: v, ttlSeconds: 86_400 })
        : Promise.reject(
            Object.assign(new Error('nf'), {
              getStatus: () => 404,
            }),
          );
    }),
    getChapter: jest.fn().mockResolvedValue({
      data: { verses: [{ number: 1, text: 'In the beginning.' }] },
      ttlSeconds: 600,
    }),
  };
  const service = new BibleService(
    provider as unknown as YouVersionProvider,
    new NoCache() as unknown as BibleCache,
  );
  return { service, provider };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as AppException).error.code;
  }
  return 'none';
}

describe('BibleService', () => {
  it('translations: English versions with attribution, sorted, shortest ttl', async () => {
    const { service } = makeService([
      version({
        id: 111,
        abbreviation: 'NIV11',
        localized_abbreviation: 'NIV',
        localized_title: 'New International Version',
      }),
      version({
        id: 3034,
        abbreviation: 'BSB',
        copyright: null,
        promotional_content: 'Public Domain',
      }),
      version({ id: 12, abbreviation: 'ASV', copyright: null }),
      version({ id: 5, abbreviation: 'RVR', language_tag: 'es' }),
      version({ id: 6, abbreviation: 'ENGB', language_tag: 'en-GB' }),
    ]);
    const res = await service.translations();
    expect(res.value).toEqual([
      {
        id: 3034,
        abbreviation: 'BSB',
        name: 'X Bible',
        language: 'en',
        copyright: 'Public Domain',
      },
      {
        id: 6,
        abbreviation: 'ENGB',
        name: 'X Bible',
        language: 'en-GB',
        copyright: 'Copyright X',
      },
      {
        id: 111,
        abbreviation: 'NIV',
        name: 'New International Version',
        language: 'en',
        copyright: 'Copyright X',
      },
    ]);
    expect(res.ttlSeconds).toBe(3_600);
  });

  describe('a version that fails to load', () => {
    const down = (id: number) =>
      new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.BIBLE_UNAVAILABLE,
        `YouVersion bibles/${id} failed (HTTP 500)`,
      );
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => warn.mockRestore());

    it('is left out of this answer only, not kept by the phone, and logged by id', async () => {
      const { service, provider } = makeService([
        version({ id: 1, abbreviation: 'BSB' }),
        version({ id: 2, abbreviation: 'NIV' }),
      ]);
      provider.getBible.mockImplementationOnce(() => Promise.reject(down(1)));
      const res = await service.translations();
      expect(res.value.map((t) => t.abbreviation)).toEqual(['NIV']);
      expect(res.ttlSeconds).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Translation 1 left out'),
      );

      // the next call tries it again
      const again = await service.translations();
      expect(again.value.map((t) => t.abbreviation)).toEqual(['BSB', 'NIV']);
      expect(again.ttlSeconds).toBe(3_600);
    });

    it('every version failing → BIBLE_UNAVAILABLE', async () => {
      const { service, provider } = makeService([
        version({ id: 1 }),
        version({ id: 2 }),
      ]);
      provider.getBible.mockImplementation((id: number) =>
        Promise.reject(down(id)),
      );
      expect(await codeOf(service.translations())).toBe('BIBLE_UNAVAILABLE');
    });

    it('the list call failing → BIBLE_UNAVAILABLE', async () => {
      const { service, provider } = makeService([version({ id: 1 })]);
      provider.listBibles.mockRejectedValueOnce(down(0));
      expect(await codeOf(service.translations())).toBe('BIBLE_UNAVAILABLE');
      expect(provider.getBible).not.toHaveBeenCalled();
    });

    it('an unexpected error still fails the request', async () => {
      const { service, provider } = makeService([
        version({ id: 1 }),
        version({ id: 2 }),
      ]);
      provider.getBible.mockImplementationOnce(() =>
        Promise.reject(new TypeError('bug')),
      );
      await expect(service.translations()).rejects.toThrow('bug');
    });
  });

  it('not configured → BIBLE_UNAVAILABLE for both, nothing fetched', async () => {
    const { service, provider } = makeService([version({})], false);
    expect(await codeOf(service.translations())).toBe('BIBLE_UNAVAILABLE');
    expect(await codeOf(service.chapter(1, 'JHN', 1))).toBe(
      'BIBLE_UNAVAILABLE',
    );
    expect(provider.listBibles).not.toHaveBeenCalled();
  });

  it('chapter: verses, copyright, reference fallback and the shorter ttl', async () => {
    const { service } = makeService([version({ id: 1 })]);
    const res = await service.chapter(1, 'JHN', 1);
    expect(res.value).toEqual({
      translation: { id: 1, abbreviation: 'X', name: 'X Bible' },
      book: 'JHN',
      chapter: 1,
      reference: 'John 1',
      verses: [{ number: 1, text: 'In the beginning.' }],
      copyright: 'Copyright X',
    });
    expect(res.ttlSeconds).toBe(600);
  });

  it('chapter: a book the version lacks → CHAPTER_NOT_FOUND without fetching', async () => {
    const { service, provider } = makeService([
      version({ id: 1, books: ['MAT'] }),
    ]);
    expect(await codeOf(service.chapter(1, 'GEN', 1))).toBe(
      'CHAPTER_NOT_FOUND',
    );
    expect(provider.getChapter).not.toHaveBeenCalled();
  });

  it.each([
    ['not English', { language_tag: 'es' }],
    ['no attribution', { copyright: null, promotional_content: '  ' }],
  ])('chapter: %s → TRANSLATION_NOT_FOUND', async (_, over) => {
    const { service } = makeService([version({ id: 1, ...over })]);
    expect(await codeOf(service.chapter(1, 'JHN', 1))).toBe(
      'TRANSLATION_NOT_FOUND',
    );
  });

  it('hidden translations are left out of the list, any case', async () => {
    const { service } = makeService([
      version({ id: 1, abbreviation: 'BSB' }),
      version({ id: 2, abbreviation: 'TPT' }),
      version({ id: 3, localized_abbreviation: 'tojb2011' }),
      version({ id: 4, abbreviation: 'WMB' }),
      version({ id: 5, abbreviation: ' Wmbbe ' }),
    ]);
    const res = await service.translations();
    expect(res.value.map((t) => t.abbreviation)).toEqual(['BSB']);
  });

  it('chapter: a hidden translation → TRANSLATION_NOT_FOUND without fetching text', async () => {
    const { service, provider } = makeService([
      version({ id: 2, abbreviation: 'tpt' }),
    ]);
    expect(await codeOf(service.chapter(2, 'JHN', 1))).toBe(
      'TRANSLATION_NOT_FOUND',
    );
    expect(provider.getChapter).not.toHaveBeenCalled();
  });

  it('isHidden matches only the listed abbreviations', () => {
    for (const a of ['TPT', 'tpt', 'TOJB2011', 'wmb', 'WMBBE']) {
      expect(isHidden(a)).toBe(true);
    }
    for (const a of ['TOJB', 'WEB', 'NIV', 'TPT2', '']) {
      expect(isHidden(a)).toBe(false);
    }
  });
});

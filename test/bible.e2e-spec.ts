import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AxiosError, AxiosHeaders } from 'axios';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { env } from '../src/config/env.validation';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { bibleCacheKeys } from '../src/modules/bible/bible.service';
import { YouVersionProvider } from '../src/modules/bible/youversion.provider';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { BibleChapter, BibleTranslation } from '../src/types/bible.types';

// Block 6.1: Bible routes with YouVersion's HTTP stubbed (no network)

jest.setTimeout(60_000);

const DOMAIN = '@bible-e2e.test';
const FAKE_KEY = 'e2e-fake-youversion-key';

type Reply = { data: string; headers: Record<string, string> };
const DAY_CACHE = { 'cache-control': 'public, max-age=86400' };
const HOUR_CACHE = { 'cache-control': 'public, max-age=3600' };

// Bible versions the fake YouVersion knows; 12 has no attribution, 5 is Spanish, 1849 / 2163 hidden.
const VERSIONS: Record<number, Record<string, unknown>> = {
  3034: {
    id: 3034,
    abbreviation: 'BSB',
    localized_abbreviation: 'BSB',
    title: 'Berean Standard Bible',
    localized_title: 'Berean Standard Bible',
    language_tag: 'en',
    copyright: 'Public Domain',
    promotional_content: 'Public Domain',
    books: ['GEN', 'PSA', 'JHN'],
  },
  3427: {
    id: 3427,
    abbreviation: 'TCENT',
    localized_abbreviation: 'TCENT',
    title: 'The Text-Critical English New Testament',
    localized_title: 'The Text-Critical English New Testament',
    language_tag: 'en',
    copyright: 'Copyright © 2022 Robert Adam Boyd',
    books: ['MAT', 'JHN'],
  },
  12: {
    id: 12,
    abbreviation: 'ASV',
    title: 'American Standard Version',
    language_tag: 'en',
    copyright: null,
    promotional_content: null,
  },
  // hidden by abbreviation (HIDDEN_TRANSLATIONS), whatever the case
  1849: {
    id: 1849,
    abbreviation: 'TPT',
    localized_abbreviation: 'TPT',
    title: 'The Passion Translation',
    language_tag: 'en',
    copyright: 'Copyright TPT',
    books: ['JHN'],
  },
  2163: {
    id: 2163,
    abbreviation: 'WMBBE',
    localized_abbreviation: 'wmbbe',
    title: 'World Messianic Bible British Edition',
    language_tag: 'en',
    copyright: 'Public Domain',
    books: ['JHN'],
  },
  5: {
    id: 5,
    abbreviation: 'RVR',
    title: 'Reina-Valera',
    language_tag: 'es',
    copyright: 'Dominio público',
  },
};

const JOHN_3 =
  '<div><div class="p"><span class="yv-v" v="1"></span><span class="yv-vlbl">1</span>Now there was a man of the Pharisees named Nicodemus, a leader of the Jews. ' +
  '<span class="yv-v" v="2"></span><span class="yv-vlbl">2</span>He came to Jesus at night.</div>' +
  '<div class="p"><span class="yv-v" v="16"></span><span class="yv-vlbl">16</span>For God so loved the world that He gave His one and only Son, that everyone who believes in Him shall not perish but have eternal life.</div></div>';

const notFound = (path: string) =>
  new AxiosError(`404 ${path}`, '404', undefined, undefined, {
    status: 404,
    statusText: 'Not Found',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: '{"message":"Not Found"}',
  });
const serverError = (status: number) =>
  new AxiosError(`${status}`, String(status), undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: '',
  });

// The fake YouVersion behind the provider's axios instance.
class FakeYouVersion {
  calls: string[] = [];
  failWith: number | null = null;
  // paths that answer 500 every time
  failPaths = new Set<string>();

  get = (
    path: string,
    opts: { headers: Record<string, string> },
  ): Promise<Reply> => {
    this.calls.push(path);
    if (opts.headers['X-YVP-App-Key'] !== FAKE_KEY) {
      return Promise.reject(new Error('unexpected key'));
    }
    if (this.failWith) return Promise.reject(serverError(this.failWith));
    if (this.failPaths.has(path)) return Promise.reject(serverError(500));
    const reply = (
      body: unknown,
      headers: Record<string, string> = DAY_CACHE,
    ): Promise<Reply> =>
      Promise.resolve({ data: JSON.stringify(body), headers });

    if (path === 'bibles') {
      const data = Object.values(VERSIONS)
        .filter((v) => v.language_tag === 'en')
        .map((v) => ({ id: v.id, abbreviation: v.abbreviation }));
      return reply({ data, next_page_token: null }, HOUR_CACHE);
    }
    const version = /^bibles\/(\d+)$/.exec(path);
    if (version) {
      const v = VERSIONS[Number(version[1])];
      return v ? reply(v) : Promise.reject(notFound(path));
    }
    const passage = /^bibles\/(\d+)\/passages\/(\w+)\.(\d+)$/.exec(path);
    if (passage && passage[2] === 'JHN' && passage[3] === '3') {
      return reply({ id: 'JHN.3', content: JOHN_3, reference: 'John 3' });
    }
    if (passage && passage[2] === 'PSA' && passage[3] === '23') {
      // no Cache-Control: must not be kept
      return reply(
        {
          id: 'PSA.23',
          content: '<span class="yv-v" v="1"></span>The LORD is my shepherd.',
        },
        {},
      );
    }
    return Promise.reject(notFound(path));
  };
}

describe('Bible (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let token: string;
  const fake = new FakeYouVersion();
  const originalKey = env.YOUVERSION_APP_KEY;

  const http = () => request(app.getHttpServer());
  const authed = (path: string) =>
    http().get(path).set('Authorization', `Bearer ${token}`);
  const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorOf = (res: request.Response) =>
    (res.body as { error: { code: string } }).error.code;

  const clearCache = () =>
    redis.client.del(
      bibleCacheKeys.list('en'),
      ...Object.keys(VERSIONS).map((id) => bibleCacheKeys.version(Number(id))),
      bibleCacheKeys.chapter(3034, 'JHN', 3),
      bibleCacheKeys.chapter(3034, 'PSA', 23),
      bibleCacheKeys.chapter(3427, 'JHN', 3),
      bibleCacheKeys.chapter(1849, 'JHN', 3),
      bibleCacheKeys.chapter(2163, 'JHN', 3),
    );
  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    env.YOUVERSION_APP_KEY = FAKE_KEY;
    const provider = new YouVersionProvider();
    // swap the provider's axios instance for the fake, so nothing leaves the machine
    (provider as unknown as { http: { get: unknown } }).http = {
      get: fake.get,
    };

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(YouVersionProvider)
      .useValue(provider)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await cleanUsers();
    await clearCache();

    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `reader-${Date.now()}${DOMAIN}`,
        name: 'Bible Reader',
        passwordHash: null,
      }),
    });
    token = (await app.get(AuthService).startSession(user, {})).accessToken;
  });

  beforeEach(() => {
    env.YOUVERSION_APP_KEY = FAKE_KEY;
    fake.failWith = null;
    fake.failPaths.clear();
    fake.calls = [];
  });

  afterAll(async () => {
    env.YOUVERSION_APP_KEY = originalKey;
    if (prisma) await cleanUsers();
    if (redis) await clearCache();
    await app?.close();
  });

  it('both routes need a session', async () => {
    const a = await http().get('/v1/bible/translations');
    expect(a.status).toBe(401);
    const b = await http().get('/v1/bible/3034/JHN/3');
    expect(b.status).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  describe('GET /v1/bible/translations', () => {
    it('lists English versions with attribution, sorted by abbreviation, hidden ones left out', async () => {
      const res = await authed('/v1/bible/translations').expect(200);
      expect(dataOf<BibleTranslation[]>(res)).toEqual([
        {
          id: 3034,
          abbreviation: 'BSB',
          name: 'Berean Standard Bible',
          language: 'en',
          copyright: 'Public Domain',
        },
        {
          id: 3427,
          abbreviation: 'TCENT',
          name: 'The Text-Critical English New Testament',
          language: 'en',
          copyright: 'Copyright © 2022 Robert Adam Boyd',
        },
      ]);
      // the list's 1 hour max-age is shorter than our 1 day cap
      expect(res.headers['cache-control']).toMatch(
        /^private, max-age=3[456]\d\d$/,
      );
      expect(fake.calls).toContain('bibles');
    });

    it('a second call is served from Redis', async () => {
      await authed('/v1/bible/translations').expect(200);
      expect(fake.calls).toEqual([]);
      const ttl = await redis.client.ttl(bibleCacheKeys.list('en'));
      expect(ttl).toBeGreaterThan(3_000);
      expect(ttl).toBeLessThanOrEqual(3_600);
    });
  });

  describe('GET /v1/bible/:translation/:book/:chapter', () => {
    it('returns plain verses and the copyright', async () => {
      const res = await authed('/v1/bible/3034/JHN/3').expect(200);
      expect(dataOf<BibleChapter>(res)).toEqual({
        translation: {
          id: 3034,
          abbreviation: 'BSB',
          name: 'Berean Standard Bible',
        },
        book: 'JHN',
        chapter: 3,
        reference: 'John 3',
        verses: [
          {
            number: 1,
            text: 'Now there was a man of the Pharisees named Nicodemus, a leader of the Jews.',
          },
          { number: 2, text: 'He came to Jesus at night.' },
          {
            number: 16,
            text: 'For God so loved the world that He gave His one and only Son, that everyone who believes in Him shall not perish but have eternal life.',
          },
        ],
        copyright: 'Public Domain',
      });
      expect(res.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
      expect(fake.calls).toContain('bibles/3034/passages/JHN.3');
    });

    it('a second call (lower-case book) is a cache hit, kept no longer than max-age', async () => {
      const res = await authed('/v1/bible/3034/jhn/3').expect(200);
      expect(dataOf<BibleChapter>(res).verses).toHaveLength(3);
      expect(fake.calls).toEqual([]);
      const ttl = await redis.client.ttl(
        bibleCacheKeys.chapter(3034, 'JHN', 3),
      );
      expect(ttl).toBeGreaterThan(80_000);
      expect(ttl).toBeLessThanOrEqual(86_400);
    });

    it('an answer with no max-age is served but not cached', async () => {
      const res = await authed('/v1/bible/3034/PSA/23').expect(200);
      expect(dataOf<BibleChapter>(res).verses).toEqual([
        { number: 1, text: 'The LORD is my shepherd.' },
      ]);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(
        await redis.client.exists(bibleCacheKeys.chapter(3034, 'PSA', 23)),
      ).toBe(0);
    });

    it.each([
      ['/v1/bible/abc/JHN/3', 'translation id'],
      ['/v1/bible/0/JHN/3', 'translation id'],
      ['/v1/bible/3034/XYZ/3', 'USFM'],
      ['/v1/bible/3034/John/3', 'USFM'],
      ['/v1/bible/3034/JHN/0', 'chapter'],
      ['/v1/bible/3034/JHN/abc', 'chapter'],
      ['/v1/bible/3034/JHN/22', 'chapters'],
    ])('%s → 400 VALIDATION_FAILED', async (path, word) => {
      const res = await authed(path).expect(400);
      expect(errorOf(res)).toBe('VALIDATION_FAILED');
      expect(
        (res.body as { error: { message: string } }).error.message,
      ).toContain(word);
      expect(fake.calls).toEqual([]);
    });

    it('a book the translation lacks → 404 CHAPTER_NOT_FOUND', async () => {
      const res = await authed('/v1/bible/3427/GEN/1').expect(404);
      expect(errorOf(res)).toBe('CHAPTER_NOT_FOUND');
      expect(fake.calls.some((c) => c.includes('passages'))).toBe(false);
    });

    it('a chapter YouVersion does not have → 404 CHAPTER_NOT_FOUND', async () => {
      const res = await authed('/v1/bible/3034/GEN/1').expect(404);
      expect(errorOf(res)).toBe('CHAPTER_NOT_FOUND');
    });

    it.each([
      ['unknown', 999],
      ['no attribution', 12],
      ['not English', 5],
      ['hidden (TPT)', 1849],
      ['hidden (wmbbe)', 2163],
    ])('%s translation → 404 TRANSLATION_NOT_FOUND', async (_, id) => {
      const res = await authed(`/v1/bible/${id}/JHN/3`).expect(404);
      expect(errorOf(res)).toBe('TRANSLATION_NOT_FOUND');
      expect(fake.calls.some((c) => c.includes('passages'))).toBe(false);
    });
  });

  describe('unavailable', () => {
    it('YouVersion down → 503 BIBLE_UNAVAILABLE, nothing cached, recovers after', async () => {
      await clearCache();
      fake.failWith = 503;
      const a = await authed('/v1/bible/3034/JHN/3').expect(503);
      expect(errorOf(a)).toBe('BIBLE_UNAVAILABLE');
      const b = await authed('/v1/bible/translations').expect(503);
      expect(errorOf(b)).toBe('BIBLE_UNAVAILABLE');
      expect(await redis.client.exists(bibleCacheKeys.version(3034))).toBe(0);
      expect(await redis.client.exists(bibleCacheKeys.list('en'))).toBe(0);

      fake.failWith = null;
      await authed('/v1/bible/3034/JHN/3').expect(200);
    });

    it('one version failing is left out of this answer only, not kept, then tried again', async () => {
      await clearCache();
      fake.failPaths.add('bibles/3427');
      const a = await authed('/v1/bible/translations').expect(200);
      expect(dataOf<BibleTranslation[]>(a).map((t) => t.abbreviation)).toEqual([
        'BSB',
      ]);
      expect(a.headers['cache-control']).toBe('private, no-store');
      expect(await redis.client.exists(bibleCacheKeys.version(3427))).toBe(0);
      expect(await redis.client.exists(bibleCacheKeys.version(3034))).toBe(1);

      fake.failPaths.clear();
      const b = await authed('/v1/bible/translations').expect(200);
      expect(dataOf<BibleTranslation[]>(b).map((t) => t.abbreviation)).toEqual([
        'BSB',
        'TCENT',
      ]);
      expect(b.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
      expect(fake.calls).toContain('bibles/3427');
    });

    it('every version failing → 503 BIBLE_UNAVAILABLE', async () => {
      await clearCache();
      for (const id of Object.keys(VERSIONS))
        fake.failPaths.add(`bibles/${id}`);
      const res = await authed('/v1/bible/translations').expect(503);
      expect(errorOf(res)).toBe('BIBLE_UNAVAILABLE');
    });

    it('the list call failing → 503 BIBLE_UNAVAILABLE', async () => {
      await clearCache();
      fake.failPaths.add('bibles');
      const res = await authed('/v1/bible/translations').expect(503);
      expect(errorOf(res)).toBe('BIBLE_UNAVAILABLE');
      expect(fake.calls.some((c) => /^bibles\/\d+$/.test(c))).toBe(false);
    });

    it('no app key → 503 BIBLE_UNAVAILABLE on both routes, even when cached', async () => {
      env.YOUVERSION_APP_KEY = undefined;
      const a = await authed('/v1/bible/translations').expect(503);
      expect(errorOf(a)).toBe('BIBLE_UNAVAILABLE');
      const b = await authed('/v1/bible/3034/JHN/3').expect(503);
      expect(errorOf(b)).toBe('BIBLE_UNAVAILABLE');
      expect(fake.calls).toEqual([]);
    });

    it('a fresh app boots without a key and answers 503', async () => {
      env.YOUVERSION_APP_KEY = undefined;
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const bare = moduleRef.createNestApplication<NestExpressApplication>();
      configureApp(bare);
      await bare.init();
      try {
        const res = await request(bare.getHttpServer())
          .get('/v1/bible/translations')
          .set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(503);
        expect(errorOf(res)).toBe('BIBLE_UNAVAILABLE');
      } finally {
        await bare.close();
      }
    });
  });
});

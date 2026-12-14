import { Controller, Get, INestApplication, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { SkipThrottle } from '@nestjs/throttler';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { Public } from '../src/common/decorators/public.decorator';
import { AllowDuringMaintenance } from '../src/common/decorators/allow-during-maintenance.decorator';
import { AppStatusService } from '../src/modules/app-status/app-status.service';
import {
  APP_STATUS_SETTING_KEY,
  AppStatusSetting,
  FALLBACK_APP_STATUS,
} from '../src/modules/app-status/dto/app-status.dto';
import { SermonSyncModule } from '../src/modules/sermons/sermon-sync.module';
import { SermonSyncService } from '../src/modules/sermons/sermon-sync.service';
import { todaysSermonIndex } from '../src/modules/sermons/todays-sermon';
import { TODAY_SERMON_SETTING } from '../src/modules/sermons/sermons.service';
import {
  type PlaylistItem,
  YoutubeApiError,
  type YoutubeVideo,
  YoutubeProvider,
} from '../src/modules/sermons/youtube.provider';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';
import {
  APP_TOPIC_IDS,
  decideAppStatus,
  localDate,
  REQUIRED_SERMON_KEYS,
  SERMON_KEYS,
  type AppStatusResponse as AppSideStatus,
  type Sermon as AppSermon,
  todaysSermon,
} from './fixtures/lamb-app-contract';

/**
 * Phase 1 (blocks 1.1–1.3) tested together and harder: maintenance across
 * blocks, the app's own logic fed with real responses, today's-sermon parity,
 * sync edge cases, HTTP caching semantics, robustness and rate limits.
 *
 * Runs against the test database and Redis db picked by test/setup (it
 * deletes sermons and flushes the Redis db): `npm run test:e2e`.
 */

/** Test-only routes. */
@Controller('test-phase1')
class Phase1TestController {
  /** Echoes the request id pino-http assigned (from x-request-id or a UUID). */
  @Get('request-id')
  @Public()
  @SkipThrottle()
  @AllowDuringMaintenance()
  requestId(@Req() req: { id?: unknown }): { id: unknown } {
    return { id: req.id };
  }

  /** An ordinary route under the default 120 a minute limit. */
  @Get('throttled')
  @Public()
  throttled(): { pong: true } {
    return { pong: true };
  }
}

/**
 * Stands in for YouTube. `pages` is the playlist as YouTube pages it; the
 * fake joins them like the real provider does. Failures can be injected on a
 * given page or on the n-th videos.list batch.
 */
class FakeYoutube {
  configured = true;
  pages: string[][] = [];
  videos = new Map<string, YoutubeVideo>();
  /** Reject when the listing reaches this page (0-based), after reading earlier ones. */
  failOnPage: number | null = null;
  /** Reject on this getVideos call (0-based count since the last reset). */
  failOnVideosCall: number | null = null;
  videosCalls = 0;
  /** Lets a test hold a run inside listPlaylistItems. */
  gate: Promise<void> | null = null;

  get playlistId(): string {
    return 'PL-fake';
  }
  isConfigured(): boolean {
    return this.configured;
  }
  async listPlaylistItems(): Promise<PlaylistItem[]> {
    if (this.gate) await this.gate;
    const items: PlaylistItem[] = [];
    for (let p = 0; p < this.pages.length; p++) {
      if (this.failOnPage === p) {
        throw new YoutubeApiError(
          'YouTube playlistItems failed (HTTP 503)',
          503,
        );
      }
      for (const videoId of this.pages[p]) {
        items.push({
          videoId,
          title: this.videos.get(videoId)?.title ?? 'Deleted video',
        });
      }
    }
    return items;
  }
  getVideos(ids: string[]): Promise<YoutubeVideo[]> {
    const call = this.videosCalls++;
    if (this.failOnVideosCall === call) {
      return Promise.reject(
        new YoutubeApiError('YouTube videos failed (HTTP 500)', 500),
      );
    }
    return Promise.resolve(
      ids.flatMap((id) => {
        const v = this.videos.get(id);
        return v ? [{ ...v }] : [];
      }),
    );
  }
  put(id: string, over: Partial<YoutubeVideo> = {}): void {
    this.videos.set(id, {
      id,
      title: `SERMON ${id.toUpperCase()} | APOSTLE EMMANUEL IREN`,
      description: '',
      publishedAt: '2026-01-01T18:00:00Z',
      durationSec: 3600,
      privacyStatus: 'public',
      embeddable: true,
      liveBroadcastContent: 'none',
      ...over,
    });
  }
  reset(): void {
    this.configured = true;
    this.pages = [];
    this.videos.clear();
    this.failOnPage = null;
    this.failOnVideosCall = null;
    this.videosCalls = 0;
    this.gate = null;
  }
}

type ListBody = { data: { playlistId: string; sermons: AppSermon[] } };
type ErrorBody = { error: { code: string; message: string } };

const PREACHER = 'APOSTLE EMMANUEL IREN';
const LOCK_KEY = 'sermon-sync:lock';

const STATUS: AppStatusSetting = {
  minVersion: '2.0.0',
  maintenance: false,
  message: null,
  statusUrl: 'https://status.example.com',
  ios: { storeUrl: 'https://apps.apple.com/app/id0000000000' },
  android: {
    storeUrl: 'https://play.google.com/store/apps/details?id=app.lamba',
  },
};

describe('Phase 1 (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sync: SermonSyncService;
  let appStatus: AppStatusService;
  let savedStatus: { value: unknown } | null;
  const youtube = new FakeYoutube();

  const http = () => request(app.getHttpServer());
  const sermonsOf = (res: request.Response) => (res.body as ListBody).data;
  const idOf = (res: request.Response) =>
    (res.body as { data: { id: string } }).data.id;

  const resetSermons = async () => {
    await prisma.sermonProgress.deleteMany();
    await prisma.sermonNote.deleteMany();
    await prisma.sermon.deleteMany();
    await prisma.sermonSyncRun.deleteMany();
    await prisma.appSetting.deleteMany({
      where: { key: TODAY_SERMON_SETTING },
    });
  };

  async function setStatus(value: AppStatusSetting): Promise<void> {
    await prisma.appSetting.upsert({
      where: { key: APP_STATUS_SETTING_KEY },
      create: { key: APP_STATUS_SETTING_KEY, value },
      update: { value },
    });
    await appStatus.invalidate();
  }

  /** Inserts `n` visible sermons directly (faster than a sync). */
  async function insertSermons(
    n: number,
    { sameDayEvery = 1 }: { sameDayEvery?: number } = {},
  ): Promise<void> {
    await prisma.sermon.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        // Mixed case, "-" and "_" like real YouTube ids, so ordering is tested.
        id: `v${String(i).padStart(3, '0')}${i % 2 ? '_a' : '-B'}`,
        rawTitle: `SERMON ${i}`,
        title: `Sermon ${i}`,
        topic: 'FAITH' as const,
        durationSec: 600 + i,
        // Groups of `sameDayEvery` share a publish time (ties → id order).
        publishedAt: new Date(
          Date.UTC(2026, 0, 1) + Math.floor(i / sameDayEvery) * 86_400_000,
        ),
      })),
    });
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, SermonSyncModule],
      controllers: [Phase1TestController],
    })
      .overrideProvider(YoutubeProvider)
      .useValue(youtube)
      .compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication);
    await app.init();

    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sync = app.get(SermonSyncService);
    appStatus = app.get(AppStatusService);

    savedStatus = await prisma.appSetting.findUnique({
      where: { key: APP_STATUS_SETTING_KEY },
      select: { value: true },
    });
    await redis.client.flushdb();
    await resetSermons();
    await setStatus(STATUS);
  });

  afterAll(async () => {
    await resetSermons();
    if (savedStatus) {
      await setStatus(savedStatus.value as AppStatusSetting);
    } else {
      await setStatus({ ...FALLBACK_APP_STATUS });
    }
    await redis.client.flushdb();
    await app.close();
  });

  // Every test starts with fresh rate-limit counters.
  beforeEach(() => redis.client.flushdb());

  describe('maintenance across blocks', () => {
    const message = 'Scheduled maintenance until 2:00 AM WAT.';

    beforeAll(async () => {
      await resetSermons();
      await insertSermons(3);
    });

    afterAll(() => setStatus(STATUS));

    it('maintenance on: sermons and today 503 MAINTENANCE; app-status and health still work', async () => {
      await setStatus({ ...STATUS, maintenance: true, message });

      for (const path of [
        '/v1/sermons',
        '/v1/sermons/today',
        '/v1/sermons/today?date=2026-12-12',
        '/v1/sermons/today?date=not-a-date', // guard runs before validation
      ]) {
        const res = await http().get(path).expect(503);
        expect(res.body).toEqual({ error: { code: 'MAINTENANCE', message } });
        // A CDN must not keep the 503 for the sermon list's 5 minutes.
        expect(res.headers['cache-control'] ?? '').not.toContain('public');
        // Express adds its own weak ETag to every body; never the list's tag.
        expect(res.headers.etag ?? '').not.toMatch(/^"/);
      }

      // An If-None-Match that would have matched does not turn into a 304.
      await http().get('/v1/sermons').set('If-None-Match', '*').expect(503);

      const status = await http()
        .get('/v1/app-status?platform=ios')
        .expect(200);
      expect(status.body).toEqual({
        data: {
          minVersion: '2.0.0',
          maintenance: true,
          message,
          storeUrl: 'https://apps.apple.com/app/id0000000000',
          statusUrl: 'https://status.example.com',
        },
      });
      await http().get('/v1/health').expect(200);
    });

    it('turning it off in Postgres alone is not seen until the cache is dropped (30 s), then sermons are back', async () => {
      // Write "off" straight to the table, without invalidate(): this
      // instance keeps its 30 s in-memory copy, so sermons stay blocked.
      await prisma.appSetting.update({
        where: { key: APP_STATUS_SETTING_KEY },
        data: { value: STATUS },
      });
      await http().get('/v1/sermons').expect(503);

      // AppStatusService.invalidate() (what the admin panel will call)
      // drops memory + Redis, so the next request reads Postgres.
      await appStatus.invalidate();
      const res = await http().get('/v1/sermons').expect(200);
      expect(sermonsOf(res).sermons).toHaveLength(3);
      await http().get('/v1/sermons/today?date=2026-12-12').expect(200);
      const status = await http().get('/v1/app-status').expect(200);
      expect((status.body as { data: AppSideStatus }).data.maintenance).toBe(
        false,
      );
    });

    it('other routes marked @AllowDuringMaintenance() keep working', async () => {
      await setStatus({ ...STATUS, maintenance: true, message });
      await http().get('/v1/test-phase1/request-id').expect(200);
      await setStatus(STATUS);
    });
  });

  describe('contract: real responses through the app’s own logic', () => {
    it.each([
      ['1.9.9', undefined, 'update'],
      ['2.0.0', undefined, 'ok'],
      ['3.1.0', 'android', 'ok'],
    ] as const)(
      'app-status for app %s (platform %s) → %s',
      async (version, platform, kind) => {
        const res = await http()
          .get(`/v1/app-status${platform ? `?platform=${platform}` : ''}`)
          .expect(200);
        const body = (res.body as { data: AppSideStatus }).data;
        expect(decideAppStatus(body, version).kind).toBe(kind);
      },
    );

    it('app-status: update carries the store link; maintenance wins and carries the status page', async () => {
      let res = await http().get('/v1/app-status?platform=ios').expect(200);
      expect(
        decideAppStatus((res.body as { data: AppSideStatus }).data, '1.0.0'),
      ).toEqual({
        kind: 'update',
        current: '1.0.0',
        required: '2.0.0',
        storeUrl: 'https://apps.apple.com/app/id0000000000',
      });

      await setStatus({ ...STATUS, maintenance: true, message: 'Down.' });
      try {
        res = await http().get('/v1/app-status?platform=android').expect(200);
        expect(
          decideAppStatus((res.body as { data: AppSideStatus }).data, '1.0.0'),
        ).toEqual({
          kind: 'maintenance',
          message: 'Down.',
          statusUrl: 'https://status.example.com',
        });
      } finally {
        await setStatus(STATUS);
      }
    });

    it('every /v1/sermons item fits the app’s Sermon type exactly', async () => {
      await resetSermons();
      youtube.reset();
      // A varied playlist: series, parts, no preacher, every topic.
      const titles = [
        `GIVING AND RECEIVING | FAITH CONFERENCE ABUJA | ${PREACHER}`,
        `THE FAMILY ALTAR | FAITH CONFERENCE ABUJA | ${PREACHER}`,
        'EMOTIONAL INTELLIGENCE FOR LASTING LOVE PART 1',
        'EMOTIONAL INTELLIGENCE FOR LASTING LOVE PART 2',
        `PRAYING ALWAYS | ${PREACHER}`,
        'SALT AND LIGHT',
        `PILGRIMS | Pastor Tolu`,
        'Compass',
        `🔥 GRACE 🔥 | ${PREACHER}`,
      ];
      titles.forEach((title, i) =>
        youtube.put(`c${i}`, {
          title,
          durationSec: 61 + i * 997,
          publishedAt: new Date(Date.UTC(2026, 5, 1 + i, 18)).toISOString(),
        }),
      );
      youtube.pages = [titles.map((_, i) => `c${i}`)];
      await expect(sync.run()).resolves.toMatchObject({ added: titles.length });

      const res = await http().get('/v1/sermons').expect(200);
      const { playlistId, sermons } = sermonsOf(res);
      expect(typeof playlistId).toBe('string');
      expect(sermons).toHaveLength(titles.length);

      const seen = new Set<string>();
      for (const s of sermons) {
        const keys = Object.keys(s);
        for (const k of keys) expect(SERMON_KEYS).toContain(k);
        for (const k of REQUIRED_SERMON_KEYS) expect(keys).toContain(k);
        for (const v of Object.values(s)) expect(v).not.toBeNull();

        expect(typeof s.id).toBe('string');
        expect(s.id.length).toBeGreaterThan(0);
        expect(seen.has(s.id)).toBe(false);
        seen.add(s.id);
        expect(typeof s.title).toBe('string');
        expect(s.title.trim().length).toBeGreaterThan(0);
        expect(Number.isInteger(s.duration)).toBe(true);
        expect(s.duration).toBeGreaterThanOrEqual(60);
        if ('topic' in s) expect(APP_TOPIC_IDS).toContain(s.topic);
        if ('part' in s) expect(Number.isInteger(s.part)).toBe(true);
        if ('preacher' in s) expect(s.preacher!.length).toBeGreaterThan(0);
        expect(new Date(s.publishedAt).toISOString()).toBe(s.publishedAt);
      }

      // Newest first.
      const times = sermons.map((s) => Date.parse(s.publishedAt));
      expect([...times].sort((a, b) => b - a)).toEqual(times);

      // Series only for 2+ sermons in the list the app sees.
      const counts = new Map<string, number>();
      for (const s of sermons) {
        if (s.series) counts.set(s.series, (counts.get(s.series) ?? 0) + 1);
      }
      for (const n of counts.values()) expect(n).toBeGreaterThanOrEqual(2);
      expect([...counts.keys()].sort()).toEqual([
        'Emotional Intelligence for Lasting Love',
        'Faith Conference Abuja',
      ]);

      // All six topics the keywords can reach show up as the app's ids.
      expect(new Set(sermons.map((s) => s.topic))).toEqual(
        new Set(['finance', 'family', 'prayer', 'purity', 'purpose', 'faith']),
      );

      // /today returns one of these items, byte for byte.
      const today = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .expect(200);
      expect(sermons).toContainEqual((today.body as { data: AppSermon }).data);
    });

    // Handoff doc §1.2: series only for 2 or more sermons the app can see.
    it('a series whose other sermon is not embeddable is not shown as a series', async () => {
      await resetSermons();
      youtube.reset();
      youtube.put('s1', {
        title: `GRACE | YOUTH CAMP 2026 | ${PREACHER}`,
        publishedAt: '2026-07-02T18:00:00Z',
      });
      youtube.put('s2', {
        title: `FAITH | YOUTH CAMP 2026 | ${PREACHER}`,
        publishedAt: '2026-07-01T18:00:00Z',
        embeddable: false,
      });
      youtube.put('s3', { publishedAt: '2026-06-01T18:00:00Z' });
      youtube.pages = [['s1', 's2', 's3']];
      await sync.run();

      const res = await http().get('/v1/sermons').expect(200);
      const s1 = sermonsOf(res).sermons.find((s) => s.id === 's1');
      expect(s1).toBeDefined();
      expect(s1!.series).toBeUndefined();
    });
  });

  describe('today’s sermon: same pick as the app’s todaysSermon()', () => {
    const DATES = [
      '1970-01-01',
      '1970-01-02',
      '2000-02-29',
      '2024-02-29',
      '2025-12-31',
      '2026-01-01',
      '2026-03-29', // DST change in Europe
      '2026-11-01', // DST change in the US
      '2026-12-12',
      '2026-12-13',
      '2027-01-01',
      '2038-01-19',
      '2099-12-31',
      '2400-02-29',
      '9999-12-31',
      // Every 23 days across ~2 years.
      ...Array.from({ length: 32 }, (_, i) =>
        new Date(Date.UTC(2025, 0, 1) + i * 23 * 86_400_000)
          .toISOString()
          .slice(0, 10),
      ),
    ];

    it.each([1, 2, 3, 7, 13, 50])(
      'with %i sermons: every date picks what the app would',
      async (n) => {
        await resetSermons();
        await insertSermons(n, { sameDayEvery: 3 });

        const list = sermonsOf(
          await http().get('/v1/sermons').expect(200),
        ).sermons;
        expect(list).toHaveLength(n);

        for (const date of DATES) {
          const res = await http()
            .get(`/v1/sermons/today?date=${date}`)
            .expect(200);
          const expected = todaysSermon(list, localDate(date));
          expect({ date, id: idOf(res) }).toEqual({ date, id: expected.id });
          expect((res.body as { data: AppSermon }).data).toEqual(expected);
        }
      },
    );

    describe('staff pick', () => {
      let list: AppSermon[];

      beforeAll(async () => {
        await resetSermons();
        await insertSermons(5);
      });
      beforeEach(async () => {
        list = sermonsOf(await http().get('/v1/sermons').expect(200)).sermons;
      });
      afterAll(() =>
        prisma.appSetting.deleteMany({ where: { key: TODAY_SERMON_SETTING } }),
      );

      it('wins on every date', async () => {
        const picked = list[3].id;
        await prisma.appSetting.create({
          data: { key: TODAY_SERMON_SETTING, value: picked },
        });
        for (const date of DATES.slice(0, 10)) {
          const res = await http()
            .get(`/v1/sermons/today?date=${date}`)
            .expect(200);
          expect(idOf(res)).toBe(picked);
        }
        expect(idOf(await http().get('/v1/sermons/today').expect(200))).toBe(
          picked,
        );
      });

      it.each(['hidden', 'removed', 'not embeddable'] as const)(
        'when the picked sermon is %s: the daily cycle over the visible list',
        async (why) => {
          const picked = list[1].id;
          await prisma.appSetting.update({
            where: { key: TODAY_SERMON_SETTING },
            data: { value: { id: picked } },
          });
          await prisma.sermon.update({
            where: { id: picked },
            data:
              why === 'hidden'
                ? { hidden: true }
                : why === 'removed'
                  ? { removedAt: new Date() }
                  : { embeddable: false },
          });
          try {
            const visible = sermonsOf(
              await http().get('/v1/sermons').expect(200),
            ).sermons;
            expect(visible.map((s) => s.id)).not.toContain(picked);
            for (const date of DATES.slice(0, 10)) {
              const res = await http()
                .get(`/v1/sermons/today?date=${date}`)
                .expect(200);
              expect(idOf(res)).toBe(todaysSermon(visible, localDate(date)).id);
            }
          } finally {
            await prisma.sermon.update({
              where: { id: picked },
              data: { hidden: false, removedAt: null, embeddable: true },
            });
          }
        },
      );

      it.each([
        ['an empty string', ''],
        ['a number', 42],
        ['an array', ['x']],
        ['an object with a numeric id', { id: 7 }],
        ['an empty object', {}],
      ])('a setting holding %s falls back to the cycle', async (_, value) => {
        await prisma.appSetting.update({
          where: { key: TODAY_SERMON_SETTING },
          data: { value },
        });
        const res = await http()
          .get('/v1/sermons/today?date=2026-12-12')
          .expect(200);
        expect(idOf(res)).toBe(todaysSermon(list, localDate('2026-12-12')).id);
      });
    });

    it('no visible sermons → 404 SERMON_NOT_FOUND, even with a staff pick set', async () => {
      await resetSermons();
      await insertSermons(2);
      await prisma.sermon.updateMany({ data: { hidden: true } });
      await prisma.appSetting.create({
        data: { key: TODAY_SERMON_SETTING, value: 'v000-B' },
      });
      for (const path of [
        '/v1/sermons/today',
        '/v1/sermons/today?date=2026-12-12',
      ]) {
        const res = await http().get(path).expect(404);
        expect(res.body).toEqual({
          error: {
            code: 'SERMON_NOT_FOUND',
            message: 'There’s no sermon to show yet. Please check back soon.',
          },
        });
        expect(res.headers['cache-control'] ?? '').not.toContain('public');
      }
      expect(
        sermonsOf(await http().get('/v1/sermons').expect(200)).sermons,
      ).toEqual([]);
      await resetSermons();
    });

    it.each([
      ['2026-2-1', '2026-2-1'],
      ['2026-02-30', '2026-02-30'],
      ['2026-13-01', '2026-13-01'],
      ['2026-00-10', '2026-00-10'],
      ['2026-12-00', '2026-12-00'],
      ['20261212', '20261212'],
      ['12-12-2026', '12-12-2026'],
      ['a date-time', '2026-12-12T00:00:00Z'],
      ['a trailing space', '2026-12-12%20'],
      ['a leading space', '%202026-12-12'],
      ['a word', 'today'],
      ['empty', ''],
      ['year 0000', '0000-01-01'],
      ['year 0099', '0099-12-31'],
      ['full-width digits', encodeURIComponent('２０２６-12-12')],
      ['the param twice (an array)', '2026-12-12&date=2026-12-13'],
      ['5,000 characters', '9'.repeat(5000)],
    ])('rejects date: %s → 400 VALIDATION_FAILED', async (_, date) => {
      await resetSermons();
      await insertSermons(1);
      const res = await http()
        .get(`/v1/sermons/today?date=${date}`)
        .expect(400);
      expect((res.body as ErrorBody).error.code).toBe('VALIDATION_FAILED');
      expect(typeof (res.body as ErrorBody).error.message).toBe('string');
    });

    // A phone whose clock reset to the epoch west of UTC shows 1969-12-31.
    // The cycle continues backwards (non-negative modulo); the app's own
    // todaysSermon() returns undefined there, so there is no parity to keep.
    it('a date before 1970 still picks a sermon, continuing the cycle', async () => {
      await resetSermons();
      await insertSermons(3);
      const list = sermonsOf(
        await http().get('/v1/sermons').expect(200),
      ).sermons;
      for (const [date, index] of [
        ['1969-12-31', 2],
        ['1969-12-30', 1],
        ['1969-12-29', 0],
        ['1900-01-01', todaysSermonIndex('1900-01-01', 3)],
      ] as const) {
        const res = await http()
          .get(`/v1/sermons/today?date=${date}`)
          .expect(200);
        expect(idOf(res)).toBe(list[index].id);
      }
    });
  });

  describe('sync edge cases (fake YouTube)', () => {
    let etag: string;
    const currentEtag = async () =>
      (await http().get('/v1/sermons').expect(200)).headers.etag;

    beforeAll(async () => {
      await resetSermons();
      youtube.reset();
      youtube.put('a', {
        title: `THE SURE MERCIES OF DAVID | WOFBEC 2026 | ${PREACHER}`,
        publishedAt: '2026-11-30T18:00:00Z',
      });
      youtube.put('b', {
        title: `HOW MIRACLES HAPPEN | WOFBEC 2026 | ${PREACHER}`,
        publishedAt: '2026-11-29T18:00:00Z',
      });
      // In the playlist twice, on two pages.
      youtube.put('dup', {
        title: `WALKING IN LOVE | ${PREACHER}`,
        publishedAt: '2026-11-28T18:00:00Z',
      });
      // Exactly 60 s: a sermon, not a Short.
      youtube.put('sixty', {
        title: 'ONE MINUTE OF GRACE',
        publishedAt: '2026-11-27T18:00:00Z',
        durationSec: 60,
      });
      youtube.put('upper', {
        title: 'GRACE CLIP #SHORTS',
        publishedAt: '2026-11-26T18:00:00Z',
        durationSec: 180,
      });
      youtube.put('mixed', {
        title: 'FAITH CLIP',
        description: 'From Sunday. #ShOrTs',
        publishedAt: '2026-11-25T18:00:00Z',
        durationSec: 120,
      });
      youtube.put('nopipe', {
        title: 'THE KINGDOM MANDATE',
        publishedAt: '2026-11-24T18:00:00Z',
      });
      // A full sermon whose description mentions #shorts: kept.
      youtube.put('longtag', {
        title: 'THE FULL SERVICE',
        description: 'Watch the clips on our #shorts channel.',
        publishedAt: '2026-11-24T12:00:00Z',
        durationSec: 5400,
      });
      youtube.put('emoji', {
        title: `🔥 FIRE ON THE ALTAR 🔥 | ${PREACHER}`,
        publishedAt: '2026-11-23T18:00:00Z',
      });
      youtube.put('unicode', {
        title: 'Ìgbàgbọ́ àti Ìfẹ́ | Pastor Tolu',
        publishedAt: '2026-11-22T18:00:00Z',
      });
      youtube.pages = [
        ['a', 'b', 'dup'],
        ['dup', 'sixty', 'upper', 'mixed'],
        ['nopipe', 'longtag', 'emoji', 'unicode', 'a'],
      ];
    });

    it('first run: duplicates kept once, 60 s kept, #Shorts (≤ 3 min) in any case skipped, long #shorts mention kept, odd titles cleaned', async () => {
      const result = await sync.run();
      expect(result).toMatchObject({
        status: 'ok',
        added: 8,
        updated: 0,
        removed: 0,
        unchanged: 0,
        skipped: { private: 0, short: 2, live: 0, deleted: 0 },
      });

      const res = await http().get('/v1/sermons').expect(200);
      const sermons = sermonsOf(res).sermons;
      expect(sermons.map((s) => s.id)).toEqual([
        'a',
        'b',
        'dup',
        'sixty',
        'nopipe',
        'longtag',
        'emoji',
        'unicode',
      ]);
      const byId = new Map(sermons.map((s) => [s.id, s]));
      expect(byId.get('sixty')).toMatchObject({ duration: 60 });
      expect(byId.get('longtag')).toMatchObject({
        title: 'The Full Service',
        duration: 5400,
      });
      expect(byId.get('nopipe')).toEqual({
        id: 'nopipe',
        title: 'The Kingdom Mandate',
        duration: 3600,
        topic: 'faith',
        publishedAt: '2026-11-24T18:00:00.000Z',
      });
      expect(byId.get('emoji')).toMatchObject({
        title: '🔥 Fire on the Altar 🔥',
        preacher: 'Apostle Emmanuel Iren',
        topic: 'prayer',
      });
      expect(byId.get('unicode')).toMatchObject({
        title: 'Ìgbàgbọ́ àti Ìfẹ́',
        preacher: 'Pastor Tolu',
      });
      expect(byId.get('a')).toMatchObject({ series: 'WOFBEC 2026' });
      etag = res.headers.etag;
    });

    it('two more runs with nothing new write nothing: same updatedAt, same ETag', async () => {
      const before = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      for (let i = 0; i < 2; i++) {
        await expect(sync.run()).resolves.toMatchObject({
          status: 'ok',
          added: 0,
          updated: 0,
          removed: 0,
          unchanged: 8,
        });
      }
      const after = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      expect(after).toEqual(before);
      expect(await currentEtag()).toBe(etag);
      await http().get('/v1/sermons').set('If-None-Match', etag).expect(304);
    });

    it('a run while another run holds the lock skips, writes no run row, and leaves the lock alone', async () => {
      await redis.client.set(LOCK_KEY, 'someone-else', 'EX', 60);
      const runs = await prisma.sermonSyncRun.count();
      try {
        await expect(sync.run()).resolves.toEqual({
          status: 'skipped',
          reason: 'already-running',
        });
        expect(await prisma.sermonSyncRun.count()).toBe(runs);
        expect(await redis.client.get(LOCK_KEY)).toBe('someone-else');
      } finally {
        await redis.client.del(LOCK_KEY);
      }
    });

    it('two runs started together: one runs, the other skips; the lock is released after', async () => {
      let open!: () => void;
      youtube.gate = new Promise<void>((r) => (open = r));
      const first = sync.run();
      // Give the first run time to take the lock before the second starts.
      await new Promise((r) => setTimeout(r, 50));
      const second = sync.run();
      await expect(second).resolves.toEqual({
        status: 'skipped',
        reason: 'already-running',
      });
      open();
      await expect(first).resolves.toMatchObject({ status: 'ok' });
      youtube.gate = null;
      expect(await redis.client.get(LOCK_KEY)).toBeNull();

      const both = await Promise.all([sync.run(), sync.run()]);
      expect(both.map((r) => r.status).sort()).toEqual(['ok', 'skipped']);
    });

    it('YouTube failing on page 3 of the playlist soft-deletes nothing', async () => {
      youtube.failOnPage = 2; // 'nopipe', 'emoji', 'unicode' live on page 3
      try {
        await expect(sync.run()).rejects.toThrow('HTTP 503');
      } finally {
        youtube.failOnPage = null;
      }
      expect(
        await prisma.sermon.count({ where: { removedAt: { not: null } } }),
      ).toBe(0);
      expect(await currentEtag()).toBe(etag);
      const run = await prisma.sermonSyncRun.findFirstOrThrow({
        orderBy: { startedAt: 'desc' },
      });
      expect(run.error).toContain('HTTP 503');
      expect(await redis.client.get(LOCK_KEY)).toBeNull();
    });

    it('YouTube failing on a videos.list batch soft-deletes nothing', async () => {
      youtube.videosCalls = 0;
      youtube.failOnVideosCall = 0;
      try {
        await expect(sync.run()).rejects.toThrow('HTTP 500');
      } finally {
        youtube.failOnVideosCall = null;
      }
      expect(
        await prisma.sermon.count({ where: { removedAt: { not: null } } }),
      ).toBe(0);
      expect(await currentEtag()).toBe(etag);
    });

    it('a run in which every video turned into a Short refuses to empty the list', async () => {
      const saved = new Map(youtube.videos);
      for (const [id, v] of youtube.videos) {
        youtube.videos.set(id, { ...v, durationSec: 30 });
      }
      try {
        await expect(sync.run()).rejects.toThrow('no sermons');
      } finally {
        youtube.videos = saved;
      }
      expect(await currentEtag()).toBe(etag);
    });

    it('the sync never touches `hidden`, even when the video changed', async () => {
      await prisma.sermon.update({
        where: { id: 'b' },
        data: { hidden: true },
      });
      youtube.put('b', {
        title: `HOW MIRACLES HAPPEN AGAIN | WOFBEC 2026 | ${PREACHER}`,
        publishedAt: '2026-11-29T18:00:00Z',
      });
      // 'b' changed title; 'a' loses its series: with 'b' hidden it is the
      // only WOFBEC 2026 sermon the app sees.
      await expect(sync.run()).resolves.toMatchObject({ updated: 2 });
      const b = await prisma.sermon.findUniqueOrThrow({ where: { id: 'b' } });
      expect(b).toMatchObject({
        hidden: true,
        title: 'How Miracles Happen Again',
      });
      const sermons = sermonsOf(
        await http().get('/v1/sermons').expect(200),
      ).sermons;
      expect(sermons.map((s) => s.id)).not.toContain('b');
      expect(sermons.find((s) => s.id === 'a')!.series).toBeUndefined();
    });
  });

  describe('HTTP semantics', () => {
    let etag: string;

    beforeAll(async () => {
      await resetSermons();
      await insertSermons(4);
    });

    it('200 carries a strong ETag and Cache-Control', async () => {
      const res = await http().get('/v1/sermons').expect(200);
      etag = res.headers.etag;
      expect(etag).toMatch(/^"[\w-]+"$/);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.headers['content-type']).toMatch(/^application\/json/);
    });

    it.each([
      ['the tag itself', (t: string) => t],
      ['the weak form', (t: string) => `W/${t}`],
      ['a list with it last', (t: string) => `"a", "b", ${t}`],
      ['a list with no spaces', (t: string) => `"a",${t},"b"`],
      ['a list with its weak form', (t: string) => `"a", W/${t}`],
      ['*', () => '*'],
    ])('If-None-Match: %s → 304, empty body, same headers', async (_, make) => {
      const res = await http()
        .get('/v1/sermons')
        .set('If-None-Match', make(etag))
        .expect(304);
      expect(res.text).toBe('');
      expect(res.body).toEqual({});
      expect(res.headers.etag).toBe(etag);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
    });

    it.each([
      ['another tag', () => '"nope"'],
      ['a list without it', () => '"a", "b"'],
      ['the tag without quotes', (t: string) => t.slice(1, -1)],
      ['the tag in other case', (t: string) => t.toUpperCase()],
      ['empty', () => ''],
    ])('If-None-Match: %s → 200 with the list', async (_, make) => {
      const header = make(etag);
      // An all-lower/upper tag can equal itself; only check when it differs.
      if (header === etag) return;
      const res = await http()
        .get('/v1/sermons')
        .set('If-None-Match', header)
        .expect(200);
      expect(sermonsOf(res).sermons).toHaveLength(4);
    });

    it('HEAD /v1/sermons: headers like GET, no body; conditional HEAD → 304', async () => {
      const res = await http().head('/v1/sermons').expect(200);
      expect(res.text ?? '').toBe('');
      expect(res.headers.etag).toBe(etag);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      await http().head('/v1/sermons').set('If-None-Match', etag).expect(304);
    });

    it('HEAD on app-status, health and today answers 200 without a body', async () => {
      for (const path of [
        '/v1/app-status',
        '/v1/health',
        '/v1/sermons/today?date=2026-12-12',
      ]) {
        const res = await http().head(path).expect(200);
        expect(res.text ?? '').toBe('');
      }
    });

    it('/v1/sermons/today: Cache-Control on 200, an ETag from Express, and conditional GET works', async () => {
      const res = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .expect(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const tag = res.headers.etag as string | undefined;
      expect(tag).toBeDefined();
      const again = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .set('If-None-Match', tag!)
        .expect(304);
      expect(again.text).toBe('');

      // 400s are not cached as public.
      const bad = await http().get('/v1/sermons/today?date=nope').expect(400);
      expect(bad.headers['cache-control'] ?? '').not.toContain('public');
    });

    it('a write between two requests changes the ETag; reverting the visible set to the same content may reuse it', async () => {
      await prisma.sermon.update({
        where: { id: 'v001_a' },
        data: { title: 'Renamed' },
      });
      const changed = (await http().get('/v1/sermons').expect(200)).headers
        .etag;
      expect(changed).not.toBe(etag);
      await http().get('/v1/sermons').set('If-None-Match', etag).expect(200);
      etag = changed;
    });

    // A CDN or the phone's HTTP cache must never keep an error for 5 minutes.
    it('a failure while loading the list is not sent with public caching headers', async () => {
      const spy = jest
        .spyOn(prisma.sermon, 'findMany')
        .mockRejectedValueOnce(new Error('database blip'));
      try {
        const res = await http().get('/v1/sermons').expect(500);
        expect((res.body as ErrorBody).error.code).toBe('INTERNAL');
        expect(res.headers['cache-control'] ?? '').not.toContain('public');
        // Express's own weak ETag is fine; the list's strong one is not.
        expect(res.headers.etag ?? '').not.toMatch(/^"/);
      } finally {
        spy.mockRestore();
      }
    });

    it('a failure while computing the ETag (also on a conditional GET) is not cached either', async () => {
      for (const ifNoneMatch of [undefined, '*']) {
        const spy = jest
          .spyOn(prisma.sermon, 'aggregate')
          .mockRejectedValueOnce(new Error('database blip'));
        try {
          const req = http().get('/v1/sermons');
          if (ifNoneMatch) void req.set('If-None-Match', ifNoneMatch);
          const res = await req.expect(500);
          expect(res.headers['cache-control'] ?? '').not.toContain('public');
          expect(res.headers.etag ?? '').not.toMatch(/^"/);
        } finally {
          spy.mockRestore();
        }
      }
    });

    it('a failure in /today is not cached', async () => {
      const spy = jest
        .spyOn(prisma.sermon, 'count')
        .mockRejectedValueOnce(new Error('database blip'));
      try {
        const res = await http()
          .get('/v1/sermons/today?date=2026-12-12')
          .expect(500);
        expect(res.headers['cache-control'] ?? '').not.toContain('public');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('robustness', () => {
    beforeAll(async () => {
      await resetSermons();
      await insertSermons(6);
    });

    it('a very long x-request-id does not break requests', async () => {
      const long = 'x'.repeat(8000);
      for (const path of ['/v1/health', '/v1/app-status', '/v1/sermons']) {
        await http().get(path).set('x-request-id', long).expect(200);
      }
    });

    it('a normal x-request-id is used as the request id', async () => {
      const res = await http()
        .get('/v1/test-phase1/request-id')
        .set('x-request-id', 'abc-123')
        .expect(200);
      expect(res.body).toEqual({ data: { id: 'abc-123' } });
    });

    // Only up to 64 characters of [A-Za-z0-9._-]; anything else gets a UUID.
    it.each([
      ['oversized', 'x'.repeat(8000)],
      ['65 characters', 'x'.repeat(65)],
      ['odd characters', 'abc<script>'],
    ])('an %s x-request-id is replaced by a UUID', async (_, header) => {
      const res = await http()
        .get('/v1/test-phase1/request-id')
        .set('x-request-id', header)
        .expect(200);
      const id = (res.body as { data: { id: string } }).data.id;
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });

    it('unknown query params are ignored', async () => {
      const plain = await http().get('/v1/sermons').expect(200);
      const odd = await http()
        .get('/v1/sermons?limit=1&cursor=abc&topic=faith&__proto__=x')
        .expect(200);
      expect(odd.body).toEqual(plain.body);

      const today = await http()
        .get('/v1/sermons/today?date=2026-12-12&foo=bar&constructor=1')
        .expect(200);
      const today2 = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .expect(200);
      expect(today.body).toEqual(today2.body);

      await http()
        .get('/v1/app-status?platform=ios&platform=android&x=1')
        .expect(200);
    });

    it('50 parallel /v1/app-status and 50 parallel /v1/sermons all succeed and agree', async () => {
      const server = app.getHttpServer();
      const [statuses, lists] = await Promise.all([
        Promise.all(
          Array.from({ length: 50 }, () =>
            request(server).get('/v1/app-status?platform=ios'),
          ),
        ),
        Promise.all(
          Array.from({ length: 50 }, () => request(server).get('/v1/sermons')),
        ),
      ]);
      for (const r of [...statuses, ...lists]) expect(r.status).toBe(200);
      expect(new Set(statuses.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(new Set(lists.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(new Set(lists.map((r) => r.headers.etag)).size).toBe(1);
      expect(sermonsOf(lists[0]).sermons).toHaveLength(6);
    });

    it('parallel /today for different dates each match the app', async () => {
      const list = sermonsOf(
        await http().get('/v1/sermons').expect(200),
      ).sermons;
      const dates = Array.from({ length: 30 }, (_, i) =>
        new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10),
      );
      const server = app.getHttpServer();
      const results = await Promise.all(
        dates.map((d) => request(server).get(`/v1/sermons/today?date=${d}`)),
      );
      results.forEach((r, i) => {
        expect(r.status).toBe(200);
        expect(idOf(r)).toBe(todaysSermon(list, localDate(dates[i])).id);
      });
    });
  });

  describe('rate limit', () => {
    beforeAll(async () => {
      await resetSermons();
      await insertSermons(2);
    });

    // Many phones share one IP on church Wi-Fi: public reads are not limited.
    it('/v1/sermons and /v1/sermons/today are not throttled (130 requests each)', async () => {
      const server = app.getHttpServer();
      const etag = (await request(server).get('/v1/sermons').expect(200))
        .headers.etag;
      for (let i = 2; i <= 130; i++) {
        const res = await request(server)
          .get('/v1/sermons')
          .set('If-None-Match', etag);
        expect(res.status).toBe(304);
      }
      for (let i = 1; i <= 130; i++) {
        const res = await request(server).get(
          '/v1/sermons/today?date=2026-12-12',
        );
        expect(res.status).toBe(200);
      }
    });

    it('a throttled route still gets 429 RATE_LIMITED after 120 requests', async () => {
      const server = app.getHttpServer();
      for (let i = 1; i <= 120; i++) {
        const res = await request(server).get('/v1/test-phase1/throttled');
        expect(res.status).toBe(200);
      }
      const res = await request(server)
        .get('/v1/test-phase1/throttled')
        .expect(429);
      expect(res.body).toEqual({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many tries. Please wait a moment and try again.',
        },
      });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    });

    it('/v1/health and /v1/app-status are not throttled', async () => {
      const server = app.getHttpServer();
      for (let i = 1; i <= 130; i++) {
        expect((await request(server).get('/v1/health')).status).toBe(200);
      }
      for (let i = 1; i <= 130; i++) {
        expect((await request(server).get('/v1/app-status')).status).toBe(200);
      }
    });

    it('counts are kept in Redis under the app prefix', async () => {
      await http().get('/v1/test-phase1/throttled').expect(200);
      const keys = await redis.client.keys(`${REDIS_KEY_PREFIX}*`);
      expect(keys.length).toBeGreaterThan(0);
    });
  });
});

describe('Phase 1 with Redis down (e2e)', () => {
  let app: INestApplication<App>;
  let deadRedis: Redis;
  let prisma: PrismaService;
  let sync: SermonSyncService;
  const youtube = new FakeYoutube();
  const sermonsOf = (res: request.Response) => (res.body as ListBody).data;

  beforeAll(async () => {
    deadRedis = new Redis('redis://127.0.0.1:1', {
      keyPrefix: REDIS_KEY_PREFIX,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    deadRedis.on('error', () => undefined);
    await deadRedis.connect().catch(() => undefined);

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule, SermonSyncModule],
      controllers: [Phase1TestController],
    })
      .overrideProvider(RedisService)
      .useValue({
        client: deadRedis,
        ping: () => Promise.reject(new Error('redis down')),
      })
      .overrideProvider(YoutubeProvider)
      .useValue(youtube)
      .compile();
    app = moduleFixture.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication);
    await app.init();
    prisma = app.get(PrismaService);
    sync = app.get(SermonSyncService);

    await prisma.sermon.deleteMany();
    await prisma.sermonSyncRun.deleteMany();
    await prisma.sermon.create({
      data: {
        id: 'redis-down',
        rawTitle: 'GRACE',
        title: 'Grace',
        topic: 'FAITH',
        durationSec: 3600,
        publishedAt: new Date('2026-12-01T18:00:00Z'),
      },
    });
  });

  afterAll(async () => {
    await prisma.sermon.deleteMany();
    await app.close();
  });

  it('app-status still answers from Postgres', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/app-status')
      .expect(200);
    expect((res.body as { data: AppSideStatus }).data).toHaveProperty(
      'maintenance',
    );
  });

  it('GET /v1/sermons and /today still serve from Postgres', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/sermons')
      .expect(200);
    expect(sermonsOf(res).sermons.map((s) => s.id)).toEqual(['redis-down']);
    await request(app.getHttpServer())
      .get('/v1/sermons/today?date=2026-12-12')
      .expect(200);
  });

  it('the rate limiter fails open: a throttled route answers 200, never 500', async () => {
    for (let i = 0; i < 3; i++) {
      await request(app.getHttpServer())
        .get('/v1/test-phase1/throttled')
        .expect(200);
    }
  });

  it('the sermon sync does not run without its lock, and writes nothing', async () => {
    youtube.reset();
    youtube.put('new-one');
    youtube.pages = [['new-one']];
    await expect(sync.run()).rejects.toThrow('could not take the lock');
    expect(await prisma.sermonSyncRun.count()).toBe(0);
    expect(await prisma.sermon.count()).toBe(1);
  });
});

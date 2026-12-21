import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { env } from '../src/config/env.validation';
import { SermonSyncModule } from '../src/modules/sermons/sermon-sync.module';
import { SermonSyncService } from '../src/modules/sermons/sermon-sync.service';
import {
  invalidateSermonListCache,
  TODAY_SERMON_SETTING,
} from '../src/modules/sermons/sermons.service';
import {
  type PlaylistItem,
  YoutubeApiError,
  type YoutubeVideo,
} from '../src/modules/sermons/youtube.provider';
import { YoutubeProvider } from '../src/modules/sermons/youtube.provider';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

// Stands in for YouTube: a playlist (ids in order) and the videos behind it.
class FakeYoutube {
  configured = true;
  failWith: Error | null = null;
  playlist: string[] = [];
  videos = new Map<string, YoutubeVideo>();

  get playlistId(): string {
    return 'PL-fake';
  }
  isConfigured(): boolean {
    return this.configured;
  }
  listPlaylistItems(): Promise<PlaylistItem[]> {
    if (this.failWith) return Promise.reject(this.failWith);
    return Promise.resolve(
      this.playlist.map((videoId) => ({
        videoId,
        title: this.videos.get(videoId)?.title ?? 'Deleted video',
      })),
    );
  }
  getVideos(ids: string[]): Promise<YoutubeVideo[]> {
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
      title: `SERMON ${id} | APOSTLE EMMANUEL IREN`,
      description: '',
      publishedAt: '2026-01-01T18:00:00Z',
      durationSec: 3600,
      privacyStatus: 'public',
      embeddable: true,
      liveBroadcastContent: 'none',
      ...over,
    });
  }
}

const PREACHER = 'APOSTLE EMMANUEL IREN';

describe('Sermons (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sync: SermonSyncService;
  const youtube = new FakeYoutube();

  const resetDb = async () => {
    await prisma.sermonProgress.deleteMany();
    await prisma.sermonNote.deleteMany();
    await prisma.sermon.deleteMany();
    await prisma.sermonSyncRun.deleteMany();
    await prisma.appSetting.deleteMany({
      where: { key: TODAY_SERMON_SETTING },
    });
    await redis.client.del('sermon-sync:lock');
  };

  // tests write sermons straight to the database, so start each with no cached list
  beforeEach(() => invalidateSermonListCache());

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, SermonSyncModule],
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
    await resetDb();

    // The playlist, newest first (as on YouTube).
    youtube.put('newest', {
      title: `THE SURE MERCIES OF DAVID | WOFBEC 2026 | ${PREACHER}`,
      publishedAt: '2026-11-30T18:00:00Z',
      durationSec: 2676,
    });
    youtube.put('short', {
      title: 'GRACE IN 30 SECONDS #shorts',
      publishedAt: '2026-11-29T18:00:00Z',
      durationSec: 30,
    });
    youtube.put('private', {
      title: `SECRET | ${PREACHER}`,
      privacyStatus: 'private',
      publishedAt: '2026-11-28T18:00:00Z',
    });
    youtube.put('noembed', {
      title: `MONEY MATTERS | ${PREACHER}`,
      embeddable: false,
      publishedAt: '2026-11-27T18:00:00Z',
    });
    youtube.put('second', {
      title: `HOW MIRACLES HAPPEN | WOFBEC 2026 | ${PREACHER}`,
      publishedAt: '2026-11-26T18:00:00Z',
      durationSec: 3139,
    });
    youtube.put('oldest', {
      title: 'Compass',
      publishedAt: '2026-11-01T18:00:00Z',
      durationSec: 4364,
    });
    youtube.playlist = [
      'newest',
      'short',
      'private',
      'deleted', // no video behind it
      'noembed',
      'second',
      'oldest',
    ];
  });

  afterAll(async () => {
    await resetDb();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  describe('sync', () => {
    it('first sync inserts the sermons and skips private, deleted and Shorts', async () => {
      const result = await sync.run();
      expect(result).toMatchObject({
        status: 'ok',
        added: 4,
        updated: 0,
        removed: 0,
        unchanged: 0,
        skipped: { private: 1, short: 1, live: 0, deleted: 1 },
      });

      const rows = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      expect(rows.map((r) => r.id)).toEqual([
        'newest',
        'noembed',
        'oldest',
        'second',
      ]);
      const noembed = rows.find((r) => r.id === 'noembed');
      expect(noembed).toMatchObject({
        embeddable: false,
        topic: 'FINANCE',
        topicSource: 'AUTO',
      });

      const runs = await prisma.sermonSyncRun.findMany();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        added: 4,
        updated: 0,
        removed: 0,
        error: null,
      });
      expect(runs[0].finishedAt).toBeInstanceOf(Date);
    });

    it('a second sync with nothing new writes nothing', async () => {
      const before = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      const result = await sync.run();
      expect(result).toMatchObject({ added: 0, updated: 0, removed: 0 });
      const after = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      expect(after.map((r) => r.updatedAt)).toEqual(
        before.map((r) => r.updatedAt),
      );
    });
  });

  describe('GET /v1/sermons', () => {
    let etag: string;

    it('returns the app’s shape: newest first, without non-embeddable', async () => {
      const res = await http().get('/v1/sermons').expect(200);

      expect(res.body).toEqual({
        data: {
          playlistId: env.YOUTUBE_PLAYLIST_ID ?? '',
          sermons: [
            {
              id: 'newest',
              title: 'The Sure Mercies of David',
              duration: 2676,
              preacher: 'Apostle Emmanuel Iren',
              series: 'WOFBEC 2026',
              topic: 'faith',
              publishedAt: '2026-11-30T18:00:00.000Z',
            },
            {
              id: 'second',
              title: 'How Miracles Happen',
              duration: 3139,
              preacher: 'Apostle Emmanuel Iren',
              series: 'WOFBEC 2026',
              topic: 'faith',
              publishedAt: '2026-11-26T18:00:00.000Z',
            },
            {
              // No preacher, series or part: the keys are left out, not null.
              id: 'oldest',
              title: 'Compass',
              duration: 4364,
              topic: 'purpose',
              publishedAt: '2026-11-01T18:00:00.000Z',
            },
          ],
        },
      });
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.headers.etag).toMatch(/^"[\w-]+"$/);
      etag = res.headers.etag;
    });

    it('If-None-Match with the same ETag → 304 with no body', async () => {
      const res = await http()
        .get('/v1/sermons')
        .set('If-None-Match', etag)
        .expect(304);
      expect(res.text).toBe('');
      expect(res.headers.etag).toBe(etag);
      expect(res.headers['cache-control']).toBe('public, max-age=300');

      await http()
        .get('/v1/sermons')
        .set('If-None-Match', `W/${etag}`)
        .expect(304);
      await http()
        .get('/v1/sermons')
        .set('If-None-Match', '"something-else"')
        .expect(200);
    });

    it('the ETag is stable while nothing changes', async () => {
      const res = await http().get('/v1/sermons').expect(200);
      expect(res.headers.etag).toBe(etag);
    });

    it('a sermon hidden outside the app stays listed until the cache ends, then leaves and changes the ETag', async () => {
      await http().get('/v1/sermons').set('If-None-Match', etag).expect(304);
      await prisma.sermon.update({
        where: { id: 'second' },
        data: { hidden: true },
      });
      try {
        // the per-process list cache still answers for up to a minute
        await http().get('/v1/sermons').set('If-None-Match', etag).expect(304);
        invalidateSermonListCache();
        const res = await http()
          .get('/v1/sermons')
          .set('If-None-Match', etag)
          .expect(200);
        expect(res.headers.etag).not.toBe(etag);
        const ids = (
          res.body as { data: { sermons: Array<{ id: string }> } }
        ).data.sermons.map((s) => s.id);
        expect(ids).toEqual(['newest', 'oldest']);
      } finally {
        await prisma.sermon.update({
          where: { id: 'second' },
          data: { hidden: false },
        });
        invalidateSermonListCache();
      }
      // Unhiding bumps updatedAt, so the tag is new again rather than the old one.
      const res = await http()
        .get('/v1/sermons')
        .set('If-None-Match', etag)
        .expect(200);
      etag = res.headers.etag;
    });

    it('a sync that changes something updates only that row and changes the ETag', async () => {
      const before = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      youtube.put('oldest', {
        title: 'Compass',
        publishedAt: '2026-11-01T18:00:00Z',
        durationSec: 4400,
      });

      const result = await sync.run();
      expect(result).toMatchObject({
        added: 0,
        updated: 1,
        removed: 0,
        unchanged: 3,
      });

      const after = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      for (const row of after) {
        const old = before.find((b) => b.id === row.id)!;
        if (row.id === 'oldest') {
          expect(row.durationSec).toBe(4400);
          expect(row.updatedAt.getTime()).toBeGreaterThan(
            old.updatedAt.getTime(),
          );
        } else {
          expect(row.updatedAt).toEqual(old.updatedAt);
        }
      }

      const res = await http()
        .get('/v1/sermons')
        .set('If-None-Match', etag)
        .expect(200);
      expect(res.headers.etag).not.toBe(etag);
      expect(
        (
          res.body as {
            data: { sermons: Array<{ id: string; duration: number }> };
          }
        ).data.sermons.find((s) => s.id === 'oldest')?.duration,
      ).toBe(4400);
    });
  });

  describe('topics set by an admin', () => {
    it('are never overwritten by the sync', async () => {
      await prisma.sermon.update({
        where: { id: 'second' },
        data: { topic: 'PRAYER', topicSource: 'ADMIN' },
      });
      // A new title whose keywords say "finance".
      youtube.put('second', {
        title: `HOW MIRACLES HAPPEN WITH MONEY | WOFBEC 2026 | ${PREACHER}`,
        publishedAt: '2026-11-26T18:00:00Z',
        durationSec: 3139,
      });

      const result = await sync.run();
      expect(result).toMatchObject({ updated: 1 });

      const row = await prisma.sermon.findUniqueOrThrow({
        where: { id: 'second' },
      });
      expect(row).toMatchObject({
        title: 'How Miracles Happen with Money',
        topic: 'PRAYER',
        topicSource: 'ADMIN',
      });
    });
  });

  describe('videos leaving and coming back to the playlist', () => {
    it('a video missing from the playlist gets removedAt and leaves the list', async () => {
      youtube.playlist = youtube.playlist.filter((id) => id !== 'second');

      const result = await sync.run();
      // "newest" is updated too: see the series check below.
      expect(result).toMatchObject({ added: 0, updated: 1, removed: 1 });

      const row = await prisma.sermon.findUniqueOrThrow({
        where: { id: 'second' },
      });
      expect(row.removedAt).toBeInstanceOf(Date);

      // The other WOFBEC 2026 sermon is now alone, so it loses its series.
      const newest = await prisma.sermon.findUniqueOrThrow({
        where: { id: 'newest' },
      });
      expect(newest.series).toBeNull();

      const res = await http().get('/v1/sermons').expect(200);
      const ids = (
        res.body as { data: { sermons: Array<{ id: string }> } }
      ).data.sermons.map((s) => s.id);
      expect(ids).toEqual(['newest', 'oldest']);

      const runs = await prisma.sermonSyncRun.findMany({
        orderBy: { startedAt: 'desc' },
        take: 1,
      });
      expect(runs[0]).toMatchObject({ removed: 1 });
    });

    it('when it comes back, removedAt is cleared and the admin topic is still kept', async () => {
      youtube.playlist.splice(5, 0, 'second');

      const result = await sync.run();
      // "second" comes back; "newest" gets its series again.
      expect(result).toMatchObject({ added: 0, updated: 2, removed: 0 });

      const row = await prisma.sermon.findUniqueOrThrow({
        where: { id: 'second' },
      });
      expect(row.removedAt).toBeNull();
      expect(row).toMatchObject({ topic: 'PRAYER', topicSource: 'ADMIN' });

      const res = await http().get('/v1/sermons').expect(200);
      const ids = (
        res.body as { data: { sermons: Array<{ id: string }> } }
      ).data.sermons.map((s) => s.id);
      expect(ids).toEqual(['newest', 'second', 'oldest']);
    });
  });

  describe('GET /v1/sermons/today', () => {
    it('without the setting: one a day through the newest-first list, like the app', async () => {
      // Same formula as the app: days since 1970 % visible count (3 here).
      const idOn = async (date: string) =>
        (
          (await http().get(`/v1/sermons/today?date=${date}`).expect(200))
            .body as { data: { id: string } }
        ).data.id;
      expect(await idOn('2026-12-13')).toBe('second');
      expect(await idOn('2026-12-14')).toBe('oldest');
      expect(await idOn('2026-12-15')).toBe('newest');

      const res = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .expect(200);
      expect(res.body).toEqual({
        data: {
          id: 'newest',
          title: 'The Sure Mercies of David',
          duration: 2676,
          preacher: 'Apostle Emmanuel Iren',
          series: 'WOFBEC 2026',
          topic: 'faith',
          publishedAt: '2026-11-30T18:00:00.000Z',
        },
      });
    });

    it('with the setting: the sermon staff picked', async () => {
      await prisma.appSetting.upsert({
        where: { key: TODAY_SERMON_SETTING },
        create: { key: TODAY_SERMON_SETTING, value: 'oldest' },
        update: { value: 'oldest' },
      });
      const res = await http().get('/v1/sermons/today').expect(200);
      expect((res.body as { data: { id: string } }).data.id).toBe('oldest');
    });

    it('a picked sermon that is hidden or gone falls back to the newest', async () => {
      await prisma.appSetting.update({
        where: { key: TODAY_SERMON_SETTING },
        data: { value: 'noembed' },
      });
      let res = await http()
        .get('/v1/sermons/today?date=2026-12-12')
        .expect(200);
      expect((res.body as { data: { id: string } }).data.id).toBe('newest');

      await prisma.appSetting.update({
        where: { key: TODAY_SERMON_SETTING },
        data: { value: { id: 'does-not-exist' } },
      });
      res = await http().get('/v1/sermons/today?date=2026-12-13').expect(200);
      expect((res.body as { data: { id: string } }).data.id).toBe('second');
    });

    it('rejects a date that is not YYYY-MM-DD', async () => {
      const res = await http()
        .get('/v1/sermons/today?date=2026-02-30')
        .expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Please send the date as YYYY-MM-DD.',
        },
      });
    });
  });

  describe('when the sync cannot run', () => {
    it('skips, without a run row, when YouTube is not configured', async () => {
      const runsBefore = await prisma.sermonSyncRun.count();
      youtube.configured = false;
      try {
        await expect(sync.run()).resolves.toEqual({
          status: 'skipped',
          reason: 'not-configured',
        });
      } finally {
        youtube.configured = true;
      }
      expect(await prisma.sermonSyncRun.count()).toBe(runsBefore);
    });

    it('records the error on the run and changes nothing when YouTube fails', async () => {
      const before = await prisma.sermon.findMany({ orderBy: { id: 'asc' } });
      youtube.failWith = new YoutubeApiError(
        'YouTube playlistItems failed (HTTP 500)',
        500,
      );
      try {
        await expect(sync.run()).rejects.toThrow('HTTP 500');
      } finally {
        youtube.failWith = null;
      }
      const run = await prisma.sermonSyncRun.findFirstOrThrow({
        orderBy: { startedAt: 'desc' },
      });
      expect(run).toMatchObject({
        error: 'YouTube playlistItems failed (HTTP 500)',
        added: 0,
        updated: 0,
        removed: 0,
      });
      expect(run.finishedAt).toBeInstanceOf(Date);
      expect(await prisma.sermon.findMany({ orderBy: { id: 'asc' } })).toEqual(
        before,
      );
    });

    it('releases the lock when the run row cannot be written, so a retry runs', async () => {
      const create = jest
        .spyOn(prisma.sermonSyncRun, 'create')
        .mockRejectedValueOnce(new Error('database blip'));
      try {
        await expect(sync.run()).rejects.toThrow('database blip');
      } finally {
        create.mockRestore();
      }
      await expect(sync.run()).resolves.toMatchObject({ status: 'ok' });
    });

    it('refuses to empty the list when the playlist comes back empty', async () => {
      const saved = youtube.playlist;
      youtube.playlist = [];
      try {
        await expect(sync.run()).rejects.toThrow('no sermons');
      } finally {
        youtube.playlist = saved;
      }
      expect(await prisma.sermon.count({ where: { removedAt: null } })).toBe(4);
    });
  });
});

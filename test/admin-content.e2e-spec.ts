import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { StaffRole } from '../src/generated/prisma/enums';
import { ENGAGEMENT_QUEUE } from '../src/jobs/engagement.queue';
import { SERMON_SYNC_QUEUE } from '../src/jobs/sermon-sync.queue';
import { ENGAGEMENT_RUN_NOW_JOB_ID } from '../src/modules/admin/content/engagement/admin-engagement.controller';
import { SERMON_SYNC_RUN_NOW_JOB_ID } from '../src/modules/admin/content/sermons/admin-sermons.service';
import { APP_STATUS_SETTING_KEY } from '../src/modules/app-status/dto/app-status.dto';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { SermonSyncModule } from '../src/modules/sermons/sermon-sync.module';
import { SermonSyncService } from '../src/modules/sermons/sermon-sync.service';
import { TODAY_SERMON_SETTING } from '../src/modules/sermons/sermons.service';
import {
  type PlaylistItem,
  YoutubeProvider,
  type YoutubeVideo,
} from '../src/modules/sermons/youtube.provider';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type {
  AdminAppStatus,
  AdminChallenge,
  AdminPage,
  AdminPlan,
  AdminSermon,
  AdminSermonSyncRun,
  AdminTodaySermon,
  AdminVerse,
  AdminVerseStats,
  QueuedJob,
} from '../src/types/admin-content.types';
import type { AppStatusResponse } from '../src/types/app-status.types';
import type { ChallengeTemplate } from '../src/types/challenge.types';
import type { ReadingPlan } from '../src/types/plan.types';
import type { Sermon, SermonList } from '../src/types/sermon.types';

// Block 5.3: admin content area: roles, audit, sermons, plans, seed, verses, jobs

jest.setTimeout(90_000);

const DOMAIN = '@admin-content-e2e.test';
const PLAN_PREFIX = 'e2e-admin-';
const CHALLENGE_ID = 'e2e-admin-challenge';
const VERSES = ['OBA.1.3', 'OBA.1.4-5', 'OBA.1.15'];
const PREACHER = 'APOSTLE EMMANUEL IREN';

const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(join(__dirname, '../prisma/data', file), 'utf8'));
const PLANS_FILE = readJson('reading-plans.json') as ReadingPlan[];
const CHALLENGES_FILE = readJson('challenges.json') as ChallengeTemplate[];

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;

// Stands in for YouTube (as in sermons.e2e-spec.ts).
class FakeYoutube {
  playlist: string[] = [];
  videos = new Map<string, YoutubeVideo>();
  get playlistId(): string {
    return 'PL-fake';
  }
  isConfigured(): boolean {
    return true;
  }
  listPlaylistItems(): Promise<PlaylistItem[]> {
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
      title: `SERMON ${id} | ${PREACHER}`,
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

describe('Admin: content (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sync: SermonSyncService;
  let syncQueue: Queue;
  let engagementQueue: Queue;
  let originalAppStatus: unknown;
  const youtube = new FakeYoutube();
  let counter = 0;
  const tokens = {} as Record<StaffRole, string>;
  const staffIds = {} as Record<StaffRole, string>;

  const http = () => request(app.getHttpServer());
  const as = (role: StaffRole) => ({
    get: (path: string) =>
      http()
        .get(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${tokens[role]}`),
    post: (path: string, body?: object) =>
      http()
        .post(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${tokens[role]}`)
        .send(body),
    patch: (path: string, body: object) =>
      http()
        .patch(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${tokens[role]}`)
        .send(body),
    put: (path: string, body: object) =>
      http()
        .put(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${tokens[role]}`)
        .send(body),
    delete: (path: string) =>
      http()
        .delete(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${tokens[role]}`),
  });
  const editor = () => as(StaffRole.CONTENT_EDITOR);
  const superAdmin = () => as(StaffRole.SUPER_ADMIN);

  async function newUser(role: StaffRole | null = null) {
    const data = newUserData(app.get(CryptoService), {
      email: `u-${Date.now()}-${++counter}${DOMAIN}`,
      name: role ? `Staff ${role}` : 'App User',
      passwordHash: null,
    });
    await prisma.user.create({ data: { ...data, staffRole: role } });
    return data.id;
  }

  // A live 12-hour staff session and token, as the TOTP step would give.
  async function staffToken(userId: string): Promise<string> {
    const { sessionId } = await app
      .get(SessionService)
      .create(userId, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    const { accessToken } = await app
      .get(AccessTokenService)
      .sign({ userId, sessionId }, new Date(), 'admin');
    return accessToken;
  }

  const auditRows = (action: string) =>
    prisma.auditLog.findMany({
      where: { action, actorId: { in: Object.values(staffIds) } },
      orderBy: { createdAt: 'asc' },
    });

  const resetSermons = async () => {
    await prisma.sermonProgress.deleteMany();
    await prisma.sermonNote.deleteMany();
    await prisma.sermon.deleteMany();
    await prisma.sermonSyncRun.deleteMany();
    await prisma.appSetting.deleteMany({
      where: { key: TODAY_SERMON_SETTING },
    });
    await redis.client.del('sermon-sync:lock');
  };

  const cleanUp = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.circle.deleteMany({ where: { challengeId: CHALLENGE_ID } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.wordOfTheDay.deleteMany({
      where: { verseId: { in: VERSES } },
    });
    await prisma.verseFeedback.deleteMany({
      where: { verseId: { in: VERSES } },
    });
    await prisma.verse.deleteMany({ where: { id: { in: VERSES } } });
    await prisma.planProgress.deleteMany({
      where: { planId: { startsWith: PLAN_PREFIX } },
    });
    await prisma.readingPlan.deleteMany({
      where: { id: { startsWith: PLAN_PREFIX } },
    });
    await prisma.challenge.deleteMany({ where: { id: CHALLENGE_ID } });
    // Hand the seeded rows back to the files, as other suites expect.
    await prisma.readingPlan.updateMany({
      where: { id: { in: PLANS_FILE.map((p) => p.id) } },
      data: { editedAt: null, hidden: false },
    });
    await prisma.challenge.updateMany({
      where: { id: { in: CHALLENGES_FILE.map((c) => c.id) } },
      data: { editedAt: null, featuredFrom: null, featuredTo: null },
    });
    await seedReadingPlans(prisma, PLANS_FILE);
    await seedChallenges(prisma, CHALLENGES_FILE);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, SermonSyncModule],
    })
      .overrideProvider(YoutubeProvider)
      .useValue(youtube)
      .compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nest);
    await nest.init();
    app = nest;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sync = app.get(SermonSyncService);
    syncQueue = app.get<Queue>(getQueueToken(SERMON_SYNC_QUEUE), {
      strict: false,
    });
    engagementQueue = app.get<Queue>(getQueueToken(ENGAGEMENT_QUEUE), {
      strict: false,
    });
    originalAppStatus = (
      await prisma.appSetting.findUnique({
        where: { key: APP_STATUS_SETTING_KEY },
      })
    )?.value;

    await cleanUp();
    await resetSermons();
    for (const role of Object.values(StaffRole)) {
      staffIds[role] = await newUser(role);
      tokens[role] = await staffToken(staffIds[role]);
    }
  });

  afterAll(async () => {
    if (originalAppStatus === undefined) {
      await prisma.appSetting.deleteMany({
        where: { key: APP_STATUS_SETTING_KEY },
      });
    } else {
      await prisma.appSetting.update({
        where: { key: APP_STATUS_SETTING_KEY },
        data: { value: originalAppStatus as object },
      });
    }
    await syncQueue.remove(SERMON_SYNC_RUN_NOW_JOB_ID).catch(() => undefined);
    await engagementQueue
      .remove(ENGAGEMENT_RUN_NOW_JOB_ID)
      .catch(() => undefined);
    await resetSermons();
    await cleanUp();
    await app.close();
  });

  describe('roles', () => {
    const contentReads = [
      '/sermons',
      '/sermon-sync-runs',
      '/settings/today_sermon',
      '/challenges',
      '/plans',
      '/verses',
      '/verses/stats',
    ];

    it('content editors and super admins read every content area; moderators and support do not', async () => {
      for (const path of contentReads) {
        await editor().get(path).expect(200);
        await superAdmin().get(path).expect(200);
        for (const role of [StaffRole.MODERATOR, StaffRole.SUPPORT]) {
          const res = await as(role).get(path);
          expect({ path, status: res.status, code: codeOf(res) }).toEqual({
            path,
            status: 403,
            code: 'STAFF_ROLE_REQUIRED',
          });
        }
      }
    });

    it('content writes are refused to moderators and support, and audit nothing', async () => {
      const before = await prisma.auditLog.count();
      const writes = [
        as(StaffRole.MODERATOR).post('/plans', {}),
        as(StaffRole.SUPPORT).patch('/challenges/prayer-21', { title: 'x' }),
        as(StaffRole.MODERATOR).post('/sermon-sync-runs'),
        as(StaffRole.SUPPORT).post('/verses', { ref: 'OBA.1.3', text: 'x' }),
        as(StaffRole.MODERATOR).put('/settings/today_sermon', {
          sermonId: 'x',
        }),
      ];
      for (const res of await Promise.all(writes)) {
        expect([res.status, codeOf(res)]).toEqual([403, 'STAFF_ROLE_REQUIRED']);
      }
      expect(await prisma.auditLog.count()).toBe(before);
    });

    it('app status: any staff member reads it, only super admins change it; engagement run-now is super admin only', async () => {
      for (const role of Object.values(StaffRole)) {
        await as(role).get('/settings/app_status').expect(200);
      }
      const current = dataOf<AdminAppStatus>(
        await superAdmin().get('/settings/app_status'),
      ).value;
      for (const role of [
        StaffRole.CONTENT_EDITOR,
        StaffRole.MODERATOR,
        StaffRole.SUPPORT,
      ]) {
        const put = await as(role).put('/settings/app_status', current);
        expect([put.status, codeOf(put)]).toEqual([403, 'STAFF_ROLE_REQUIRED']);
        const run = await as(role).post('/engagement/run');
        expect([run.status, codeOf(run)]).toEqual([403, 'STAFF_ROLE_REQUIRED']);
      }
    });

    it('an app token gets nothing', async () => {
      await http()
        .get('/v1/admin/plans')
        .set('Authorization', 'Bearer not-a-token')
        .expect(401);
    });
  });

  describe('sermons', () => {
    beforeAll(async () => {
      youtube.put('s-new', {
        title: `THE SURE MERCIES OF DAVID | ${PREACHER}`,
        publishedAt: '2026-11-30T18:00:00Z',
      });
      youtube.put('s-mid', {
        title: `HOW TO PRAY | ${PREACHER}`,
        publishedAt: '2026-11-20T18:00:00Z',
      });
      youtube.put('s-old', {
        title: `COMPASS | ${PREACHER}`,
        publishedAt: '2026-11-10T18:00:00Z',
      });
      youtube.playlist = ['s-new', 's-mid', 's-old'];
      const result = await sync.run();
      expect(result).toMatchObject({ status: 'ok', added: 3 });
    });

    it('lists every sermon newest first, with search, filters and cursor pages', async () => {
      const first = dataOf<AdminPage<AdminSermon>>(
        await editor().get('/sermons?limit=2').expect(200),
      );
      expect(first.items.map((s) => s.id)).toEqual(['s-new', 's-mid']);
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(first.items[0]).toMatchObject({
        visible: true,
        hidden: false,
        sources: { topic: 'auto', preacher: 'auto', series: 'auto' },
      });
      const second = dataOf<AdminPage<AdminSermon>>(
        await editor()
          .get(`/sermons?limit=2&cursor=${first.nextCursor}`)
          .expect(200),
      );
      expect(second).toEqual({
        items: [expect.objectContaining({ id: 's-old' })],
        nextCursor: null,
      });

      const search = dataOf<AdminPage<AdminSermon>>(
        await editor().get('/sermons?q=pray').expect(200),
      );
      expect(search.items.map((s) => s.id)).toEqual(['s-mid']);

      const bad = await editor().get('/sermons?cursor=nonsense');
      expect([bad.status, codeOf(bad)]).toEqual([400, 'VALIDATION_FAILED']);
      await editor().get('/sermons/nope').expect(404);
    });

    it('a topic, preacher and series staff set survive the next sync run; `auto` hands one back', async () => {
      const res = await editor()
        .patch('/sermons/s-new', {
          topic: 'purity',
          preacher: 'Pastor Ada',
          series: 'Mercies',
          part: 2,
        })
        .expect(200);
      expect(dataOf<AdminSermon>(res)).toMatchObject({
        topic: 'purity',
        preacher: 'Pastor Ada',
        series: 'Mercies',
        part: 2,
        sources: { topic: 'admin', preacher: 'admin', series: 'admin' },
      });

      // YouTube changes the title; the sync applies that but keeps the staff's fields.
      youtube.put('s-new', {
        title: `THE SURE MERCIES OF DAVID (PART 1) | ${PREACHER}`,
        publishedAt: '2026-11-30T18:00:00Z',
      });
      expect(await sync.run()).toMatchObject({ status: 'ok' });
      const after = await prisma.sermon.findUniqueOrThrow({
        where: { id: 's-new' },
      });
      expect(after).toMatchObject({
        topic: 'PURITY',
        topicSource: 'ADMIN',
        preacher: 'Pastor Ada',
        series: 'Mercies',
        part: 2,
      });
      expect(after.rawTitle).toContain('(PART 1)');

      const app1 = dataOf<SermonList>(
        await http().get('/v1/sermons').expect(200),
      );
      expect(app1.sermons.find((s) => s.id === 's-new')).toMatchObject({
        topic: 'purity',
        preacher: 'Pastor Ada',
      });

      // Hand the preacher back: the next run fills it in from the title.
      await editor()
        .patch('/sermons/s-new', { auto: ['preacher'] })
        .expect(200);
      await sync.run();
      const back = await prisma.sermon.findUniqueOrThrow({
        where: { id: 's-new' },
      });
      expect(back.preacherSource).toBe('AUTO');
      expect(back.preacher).not.toBe('Pastor Ada');
      expect(back.topic).toBe('PURITY');

      const rows = await auditRows('sermon.update');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        actorType: 'STAFF',
        actorId: staffIds.CONTENT_EDITOR,
        targetType: 'sermon',
        targetId: 's-new',
      });
      expect(rows[0].meta).toMatchObject({
        changed: expect.arrayContaining(['topic', 'topicSource']) as unknown,
        topic: { from: expect.anything() as unknown, to: 'purity' },
        fields: ['part', 'preacher', 'series', 'topic'],
      });
      // Field names only, never the values typed.
      expect(JSON.stringify(rows[0].meta)).not.toContain('Pastor Ada');
    });

    it('hides a sermon from the app', async () => {
      await editor().patch('/sermons/s-old', { hidden: true }).expect(200);
      const list = dataOf<SermonList>(
        await http().get('/v1/sermons').expect(200),
      );
      expect(list.sermons.map((s) => s.id)).not.toContain('s-old');
      const hidden = dataOf<AdminPage<AdminSermon>>(
        await editor().get('/sermons?hidden=true').expect(200),
      );
      expect(hidden.items.map((s) => s.id)).toEqual(['s-old']);
      expect(hidden.items[0].visible).toBe(false);
    });

    it("today's sermon: set, on one day only, refused when hidden, cleared", async () => {
      const today = (date: string) =>
        http().get(`/v1/sermons/today?date=${date}`).expect(200);
      const cycle = dataOf<Sermon>(await today('2026-12-20')).id;
      const cycleNextDay = dataOf<Sermon>(await today('2026-12-21')).id;
      const pick = cycle === 's-mid' ? 's-new' : 's-mid';

      const set = dataOf<AdminTodaySermon>(
        await editor()
          .put('/settings/today_sermon', { sermonId: pick })
          .expect(200),
      );
      expect(set.pick).toMatchObject({ sermonId: pick, date: null });
      expect(set.pick?.sermon?.id).toBe(pick);
      expect(dataOf<Sermon>(await today('2026-12-20')).id).toBe(pick);
      expect(dataOf<Sermon>(await today('2027-03-01')).id).toBe(pick);

      // On one day only: the next day is the daily cycle again.
      await editor()
        .put('/settings/today_sermon', { sermonId: pick, date: '2026-12-20' })
        .expect(200);
      expect(dataOf<Sermon>(await today('2026-12-20')).id).toBe(pick);
      expect(dataOf<Sermon>(await today('2026-12-21')).id).toBe(cycleNextDay);

      const hidden = await editor().put('/settings/today_sermon', {
        sermonId: 's-old',
      });
      expect([hidden.status, codeOf(hidden)]).toEqual([
        409,
        'SERMON_NOT_VISIBLE',
      ]);
      const missing = await editor().put('/settings/today_sermon', {
        sermonId: 'nope',
      });
      expect([missing.status, codeOf(missing)]).toEqual([
        404,
        'ADMIN_SERMON_NOT_FOUND',
      ]);

      await editor().delete('/settings/today_sermon').expect(204);
      expect(
        dataOf<AdminTodaySermon>(
          await editor().get('/settings/today_sermon').expect(200),
        ).pick,
      ).toBeNull();
      expect(dataOf<Sermon>(await today('2026-12-20')).id).toBe(cycle);

      const setRows = await auditRows('today-sermon.set');
      expect(setRows).toHaveLength(2);
      expect(setRows[1]).toMatchObject({
        targetType: 'sermon',
        targetId: pick,
        actorId: staffIds.CONTENT_EDITOR,
      });
      expect(setRows[1].meta).toMatchObject({ date: '2026-12-20' });
      expect(await auditRows('today-sermon.clear')).toHaveLength(1);
    });

    it('lists sync runs and "run now" queues one run-now job', async () => {
      const runs = dataOf<AdminPage<AdminSermonSyncRun>>(
        await editor().get('/sermon-sync-runs?limit=2').expect(200),
      );
      expect(runs.items).toHaveLength(2);
      expect(runs.items[0]).toMatchObject({ status: 'ok', error: null });
      expect(runs.nextCursor).toEqual(expect.any(String));

      await syncQueue.remove(SERMON_SYNC_RUN_NOW_JOB_ID).catch(() => undefined);
      const first = dataOf<QueuedJob>(
        await editor().post('/sermon-sync-runs').expect(202),
      );
      expect(first).toEqual({
        queued: true,
        jobId: SERMON_SYNC_RUN_NOW_JOB_ID,
      });
      const job = await syncQueue.getJob(SERMON_SYNC_RUN_NOW_JOB_ID);
      expect(job?.name).toBe('run-now');
      // Pressed again while it waits: nothing new.
      expect(
        dataOf<QueuedJob>(await editor().post('/sermon-sync-runs').expect(202)),
      ).toEqual({ queued: false, jobId: SERMON_SYNC_RUN_NOW_JOB_ID });
      expect(await auditRows('sermon-sync.run-now')).toHaveLength(2);
    });
  });

  describe('reading plans', () => {
    const plan = (id: string): ReadingPlan => ({
      id,
      title: 'Obadiah in a day',
      icon: 'book',
      color: 'track-bible',
      tone: 'blue',
      summary: 'One short book.',
      description: 'Read the whole of Obadiah.',
      minutes: 5,
      days: [{ book: 'OBA', from: 1, title: 'Edom' }],
    });
    const plansEtag = async () =>
      (await http().get('/v1/plans').expect(200)).headers.etag;

    it('creates a plan at the end of the list; the public list and its ETag change', async () => {
      const etag = await plansEtag();
      const res = await editor()
        .post('/plans', plan(`${PLAN_PREFIX}a`))
        .expect(201);
      const created = dataOf<AdminPlan>(res);
      expect(created).toMatchObject({
        id: `${PLAN_PREFIX}a`,
        hidden: false,
        sortOrder: PLANS_FILE.length,
        activeCount: 0,
        progressCount: 0,
        editedAt: expect.any(String) as unknown,
      });
      const publicPlans = dataOf<ReadingPlan[]>(
        await http().get('/v1/plans').expect(200),
      );
      expect(publicPlans[publicPlans.length - 1]).toEqual(
        plan(`${PLAN_PREFIX}a`),
      );
      expect(await plansEtag()).not.toBe(etag);

      const again = await editor().post('/plans', plan(`${PLAN_PREFIX}a`));
      expect([again.status, codeOf(again)]).toEqual([409, 'PLAN_EXISTS']);
      const bad = await editor().post('/plans', {
        ...plan(`${PLAN_PREFIX}b`),
        days: [],
      });
      expect([bad.status, codeOf(bad)]).toEqual([400, 'VALIDATION_FAILED']);

      const [row] = await auditRows('plan.create');
      expect(row).toMatchObject({
        targetType: 'plan',
        targetId: `${PLAN_PREFIX}a`,
      });
    });

    it('editing a plan changes the public ETag (a stale If-None-Match gets 200)', async () => {
      const etag = await plansEtag();
      await http().get('/v1/plans').set('If-None-Match', etag).expect(304);
      const res = await editor()
        .patch(`/plans/${PLAN_PREFIX}a`, {
          title: 'Obadiah, slowly',
          days: [
            { book: 'OBA', from: 1, title: 'Edom' },
            { book: 'OBA', from: 1, title: 'The day of the LORD' },
          ],
          tag: 'New',
        })
        .expect(200);
      expect(dataOf<AdminPlan>(res)).toMatchObject({
        title: 'Obadiah, slowly',
        tag: 'New',
      });
      const fresh = await http()
        .get('/v1/plans')
        .set('If-None-Match', etag)
        .expect(200);
      expect(fresh.headers.etag).not.toBe(etag);
      const edited = dataOf<ReadingPlan[]>(fresh).find(
        (p) => p.id === `${PLAN_PREFIX}a`,
      );
      expect(edited?.days).toHaveLength(2);

      await editor().patch(`/plans/${PLAN_PREFIX}a`, { tag: null }).expect(200);
      const cleared = dataOf<ReadingPlan[]>(await http().get('/v1/plans')).find(
        (p) => p.id === `${PLAN_PREFIX}a`,
      );
      expect(cleared).not.toHaveProperty('tag');
      const missing = await editor().patch('/plans/nope', { title: 'x' });
      expect([missing.status, codeOf(missing)]).toEqual([
        404,
        'PLAN_NOT_FOUND',
      ]);
      expect(await auditRows('plan.update')).toHaveLength(2);
    });

    it('reorders every plan, and refuses an order that leaves one out', async () => {
      const all = dataOf<AdminPlan[]>(await editor().get('/plans').expect(200));
      const ids = all.map((p) => p.id);
      const reversed = [...ids].reverse();
      const res = await editor()
        .put('/plans/order', { ids: reversed })
        .expect(200);
      expect(dataOf<AdminPlan[]>(res).map((p) => p.id)).toEqual(reversed);
      const publicIds = dataOf<ReadingPlan[]>(
        await http().get('/v1/plans'),
      ).map((p) => p.id);
      expect(publicIds).toEqual(reversed);

      const short = await editor().put('/plans/order', { ids: ids.slice(1) });
      expect([short.status, codeOf(short)]).toEqual([
        400,
        'PLAN_ORDER_INVALID',
      ]);
      const [row] = await auditRows('plan.reorder');
      expect(row.meta).toMatchObject({ plans: ids.length });

      await editor().put('/plans/order', { ids }).expect(200);
    });

    it('hides and unhides a plan', async () => {
      await editor().post(`/plans/${PLAN_PREFIX}a/hide`).expect(200);
      let ids = dataOf<ReadingPlan[]>(await http().get('/v1/plans')).map(
        (p) => p.id,
      );
      expect(ids).not.toContain(`${PLAN_PREFIX}a`);
      await editor().post(`/plans/${PLAN_PREFIX}a/unhide`).expect(200);
      ids = dataOf<ReadingPlan[]>(await http().get('/v1/plans')).map(
        (p) => p.id,
      );
      expect(ids).toContain(`${PLAN_PREFIX}a`);
      expect(await auditRows('plan.hide')).toHaveLength(1);
      expect(await auditRows('plan.unhide')).toHaveLength(1);
    });

    it('never deletes a plan with progress (even someone who left it); deletes one without', async () => {
      await editor()
        .post('/plans', plan(`${PLAN_PREFIX}c`))
        .expect(201);
      const userId = await newUser();
      await prisma.planProgress.create({
        data: {
          userId,
          planId: `${PLAN_PREFIX}a`,
          startedAt: new Date(),
          daysDone: [1],
          active: true,
          updatedAt: new Date(),
        },
      });
      // Someone who left: a tombstone still counts.
      await prisma.planProgress.create({
        data: {
          userId,
          planId: `${PLAN_PREFIX}c`,
          startedAt: new Date(),
          daysDone: [],
          updatedAt: new Date(),
          deletedAt: new Date(),
        },
      });
      const listed = dataOf<AdminPlan>(
        await editor().get(`/plans/${PLAN_PREFIX}a`).expect(200),
      );
      expect(listed).toMatchObject({ activeCount: 1, progressCount: 1 });

      for (const id of [`${PLAN_PREFIX}a`, `${PLAN_PREFIX}c`]) {
        const res = await editor().delete(`/plans/${id}`);
        expect([res.status, codeOf(res)]).toEqual([409, 'PLAN_HAS_PROGRESS']);
        expect(await prisma.readingPlan.count({ where: { id } })).toBe(1);
      }

      await editor()
        .post('/plans', plan(`${PLAN_PREFIX}d`))
        .expect(201);
      await editor().delete(`/plans/${PLAN_PREFIX}d`).expect(204);
      expect(
        await prisma.readingPlan.count({ where: { id: `${PLAN_PREFIX}d` } }),
      ).toBe(0);
      const missing = await editor().delete(`/plans/${PLAN_PREFIX}d`);
      expect([missing.status, codeOf(missing)]).toEqual([
        404,
        'PLAN_NOT_FOUND',
      ]);

      const rows = await auditRows('plan.delete');
      expect(rows.map((r) => r.targetId)).toEqual([`${PLAN_PREFIX}d`]);
    });

    it('never shortens a plan people are on (lengthening is fine); someone who left does not count', async () => {
      // Plan a has 2 days and one person on it (the test above).
      const day = (title: string) => ({ book: 'OBA', from: 1, title });
      const before = await prisma.readingPlan.findUniqueOrThrow({
        where: { id: `${PLAN_PREFIX}a` },
      });
      const shorter = await editor().patch(`/plans/${PLAN_PREFIX}a`, {
        days: [day('Edom')],
      });
      expect([shorter.status, codeOf(shorter)]).toEqual([
        409,
        'PLAN_DAYS_IN_USE',
      ]);
      // Nothing changed, nothing audited for the refusal.
      expect(
        await prisma.readingPlan.findUniqueOrThrow({
          where: { id: `${PLAN_PREFIX}a` },
        }),
      ).toEqual(before);
      const updates = (await auditRows('plan.update')).length;

      // Same length (new titles) and longer are allowed.
      await editor()
        .patch(`/plans/${PLAN_PREFIX}a`, { days: [day('One'), day('Two')] })
        .expect(200);
      const longer = await editor()
        .patch(`/plans/${PLAN_PREFIX}a`, {
          days: [day('One'), day('Two'), day('Three')],
        })
        .expect(200);
      expect(dataOf<AdminPlan>(longer).days).toHaveLength(3);
      expect(await auditRows('plan.update')).toHaveLength(updates + 2);

      // Plan c only has someone who left it: it may get shorter (2 days, then 1).
      await editor()
        .patch(`/plans/${PLAN_PREFIX}c`, { days: [day('A'), day('B')] })
        .expect(200);
      await editor()
        .patch(`/plans/${PLAN_PREFIX}c`, { days: [day('A')] })
        .expect(200);

      // Once nobody is on plan a any more, it may get shorter too.
      await prisma.planProgress.updateMany({
        where: { planId: `${PLAN_PREFIX}a` },
        data: { deletedAt: new Date() },
      });
      await editor()
        .patch(`/plans/${PLAN_PREFIX}a`, { days: [day('One')] })
        .expect(200);
    });
  });

  describe('the seed leaves admin edits alone', () => {
    it('keeps an edited plan and challenge; still applies the file to the rest', async () => {
      // The reorder above made every plan staff-owned: start from untouched rows
      await prisma.readingPlan.updateMany({
        where: { id: { in: PLANS_FILE.map((p) => p.id) } },
        data: { editedAt: null },
      });
      await seedReadingPlans(prisma, PLANS_FILE);
      await editor()
        .patch('/plans/proverbs-31', { title: 'Proverbs, staff edition' })
        .expect(200);
      await editor()
        .patch('/challenges/psalms-7', { title: 'Psalms week (staff)' })
        .expect(200);

      const plansFile = PLANS_FILE.map((p) =>
        p.id === 'proverbs-31' || p.id === 'gospels-30'
          ? { ...p, title: `${p.title} (file)` }
          : p,
      );
      const plans = await seedReadingPlans(prisma, plansFile);
      expect(plans.kept).toBeGreaterThanOrEqual(1);
      const challengesFile = CHALLENGES_FILE.map((c) =>
        c.id === 'psalms-7' || c.id === 'prayer-21'
          ? { ...c, title: `${c.title} (file)` }
          : c,
      );
      const challenges = await seedChallenges(prisma, challengesFile);
      expect(challenges).toMatchObject({ kept: 1, updated: 1, created: 0 });

      const plan = (id: string) =>
        prisma.readingPlan.findUniqueOrThrow({ where: { id } });
      expect((await plan('proverbs-31')).title).toBe('Proverbs, staff edition');
      expect((await plan('gospels-30')).title).toMatch(/\(file\)$/);
      // The admin-made plan is not in the file and stays.
      expect(
        await prisma.readingPlan.count({ where: { id: `${PLAN_PREFIX}a` } }),
      ).toBe(1);
      const challenge = (id: string) =>
        prisma.challenge.findUniqueOrThrow({ where: { id } });
      expect((await challenge('psalms-7')).title).toBe('Psalms week (staff)');
      expect((await challenge('prayer-21')).title).toMatch(/\(file\)$/);

      // Handing a row back (editedAt cleared) lets the file apply again.
      await prisma.challenge.update({
        where: { id: 'psalms-7' },
        data: { editedAt: null },
      });
      await seedChallenges(prisma, CHALLENGES_FILE);
      expect((await challenge('psalms-7')).title).toBe(
        CHALLENGES_FILE.find((c) => c.id === 'psalms-7')!.title,
      );
    });
  });

  describe('challenges', () => {
    const challenge: ChallengeTemplate = {
      id: CHALLENGE_ID,
      title: '3 days of praise',
      kind: 'prayer',
      days: 3,
      rule: 'Pray {minutes} min daily',
      minutes: 10,
      icon: 'hand-heart',
      color: 'prayer',
    };

    it('creates, edits and features a challenge; the public list follows', async () => {
      const created = dataOf<AdminChallenge>(
        await editor().post('/challenges', challenge).expect(201),
      );
      expect(created).toMatchObject({
        ...challenge,
        track: 'PRAYER',
        sortOrder: CHALLENGES_FILE.length,
        featured: false,
        circleCount: 0,
      });
      const dup = await editor().post('/challenges', challenge);
      expect([dup.status, codeOf(dup)]).toEqual([409, 'CHALLENGE_EXISTS']);

      const etag = (await http().get('/v1/challenges')).headers.etag;
      const edited = dataOf<AdminChallenge>(
        await editor()
          .patch(`/challenges/${CHALLENGE_ID}`, {
            title: '3 days of thanks',
            minutes: null,
          })
          .expect(200),
      );
      expect(edited.title).toBe('3 days of thanks');
      expect(edited).not.toHaveProperty('minutes');
      const pub = await http().get('/v1/challenges').expect(200);
      expect(pub.headers.etag).not.toBe(etag);
      expect(
        dataOf<ChallengeTemplate[]>(pub).find((c) => c.id === CHALLENGE_ID),
      ).toEqual({
        ...challenge,
        title: '3 days of thanks',
        minutes: undefined,
      });

      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const featured = dataOf<AdminChallenge>(
        await editor()
          .post(`/challenges/${CHALLENGE_ID}/feature`, {
            from: day(-3),
            to: day(3),
          })
          .expect(200),
      );
      expect(featured).toMatchObject({
        featuredFrom: day(-3),
        featuredTo: day(3),
        featured: true,
      });
      const tooLong = await editor().post(
        `/challenges/${CHALLENGE_ID}/feature`,
        {
          from: '2026-01-01',
          to: '2099-12-31',
        },
      );
      expect([tooLong.status, codeOf(tooLong)]).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);
      const backwards = await editor().post(
        `/challenges/${CHALLENGE_ID}/feature`,
        {
          from: '2026-02-01',
          to: '2026-01-01',
        },
      );
      expect([backwards.status, codeOf(backwards)]).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);
      const unfeatured = dataOf<AdminChallenge>(
        await editor()
          .delete(`/challenges/${CHALLENGE_ID}/feature`)
          .expect(200),
      );
      expect(unfeatured).toMatchObject({ featuredFrom: null, featured: false });

      expect(await auditRows('challenge.create')).toEqual([
        expect.objectContaining({
          targetId: CHALLENGE_ID,
          targetType: 'challenge',
        }),
      ]);
      expect(await auditRows('challenge.feature')).toHaveLength(1);
      expect(await auditRows('challenge.unfeature')).toHaveLength(1);
    });

    it('refuses to change the kind while circles use the challenge', async () => {
      await prisma.circle.create({
        data: {
          name: 'Praise team',
          type: 'GROUP',
          maxMembers: 12,
          challengeId: CHALLENGE_ID,
        },
      });
      const res = await editor().patch(`/challenges/${CHALLENGE_ID}`, {
        kind: 'reading',
      });
      expect([res.status, codeOf(res)]).toEqual([409, 'CHALLENGE_IN_USE']);
      await editor()
        .patch(`/challenges/${CHALLENGE_ID}`, { kind: 'prayer', days: 5 })
        .expect(200);
      const missing = await editor().patch('/challenges/nope', { title: 'x' });
      expect([missing.status, codeOf(missing)]).toEqual([
        404,
        'CHALLENGE_NOT_FOUND',
      ]);
    });
  });

  describe('verse library', () => {
    it('creates drafts, approves them once complete, sends edited text back to draft, and counts', async () => {
      const statsBefore = dataOf<AdminVerseStats>(
        await editor().get('/verses/stats').expect(200),
      );

      const draft = dataOf<AdminVerse>(
        await editor()
          .post('/verses', {
            ref: 'oba.1.3',
            text: 'The pride of thine heart hath deceived thee.',
          })
          .expect(201),
      );
      expect(draft).toMatchObject({
        id: 'OBA.1.3',
        book: 'OBA',
        chapter: 1,
        verse: 3,
        verseEnd: null,
        status: 'DRAFT',
        picks: 0,
        feedback: { SPOKE_TO_ME: 0, SAVED: 0, SHARED: 0, SKIPPED: 0 },
      });
      await editor()
        .post('/verses', {
          ref: 'OBA.1.4-5',
          text: 'Though thou exalt thyself as the eagle…',
          thought: 'Height is not safety.',
          themes: ['purity'],
        })
        .expect(201);
      const day = dataOf<AdminVerse>(
        await editor()
          .post('/verses', {
            ref: 'OBA.1.15',
            text: 'For the day of the LORD is near upon all the heathen.',
            thought: 'What we do comes back.',
            themes: ['faith'],
            seasons: ['advent'],
          })
          .expect(201),
      );
      const dup = await editor().post('/verses', { ref: 'OBA.1.3', text: 'x' });
      expect([dup.status, codeOf(dup)]).toEqual([409, 'VERSE_EXISTS']);
      const badRef = await editor().post('/verses', {
        ref: 'Obadiah 1:3',
        text: 'x',
      });
      expect([badRef.status, codeOf(badRef)]).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);

      // No thought or theme yet: can't be approved.
      const incomplete = await editor().post('/verses/OBA.1.3/approve', {
        expectedUpdatedAt: draft.updatedAt,
      });
      expect([incomplete.status, codeOf(incomplete)]).toEqual([
        400,
        'VERSE_INCOMPLETE',
      ]);
      // the updatedAt the reviewer saw is required
      const noStamp = await editor().post('/verses/OBA.1.3/approve', {});
      expect([noStamp.status, codeOf(noStamp)]).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);

      const completed = dataOf<AdminVerse>(
        await editor()
          .patch('/verses/OBA.1.3', {
            thought: 'Pride lies to us first.',
            themes: ['purity', 'guidance'],
          })
          .expect(200),
      );
      // the reviewer opened it before that edit: refused, still a draft
      const stale = await editor().post('/verses/OBA.1.3/approve', {
        expectedUpdatedAt: draft.updatedAt,
      });
      expect([stale.status, codeOf(stale)]).toEqual([409, 'VERSE_CHANGED']);
      expect(
        (await prisma.verse.findUniqueOrThrow({ where: { id: 'OBA.1.3' } }))
          .status,
      ).toBe('DRAFT');
      const unknown = await editor().post('/verses/OBA.9.9/approve', {
        expectedUpdatedAt: draft.updatedAt,
      });
      expect([unknown.status, codeOf(unknown)]).toEqual([
        404,
        'VERSE_NOT_FOUND',
      ]);
      const approved = dataOf<AdminVerse>(
        await editor()
          .post('/verses/OBA.1.3/approve', {
            expectedUpdatedAt: completed.updatedAt,
          })
          .expect(200),
      );
      expect(approved).toMatchObject({
        status: 'APPROVED',
        reviewedBy: 'Staff CONTENT_EDITOR',
        reviewedAt: expect.any(String) as unknown,
      });
      const byPastor = dataOf<AdminVerse>(
        await editor()
          .post('/verses/OBA.1.15/approve', {
            expectedUpdatedAt: day.updatedAt,
            reviewedBy: 'Pastor Tunde',
          })
          .expect(200),
      );
      expect(byPastor.reviewedBy).toBe('Pastor Tunde');

      // Themes only: stays approved. New thought: back to draft for review.
      expect(
        dataOf<AdminVerse>(
          await editor()
            .patch('/verses/OBA.1.3', { themes: ['purity'] })
            .expect(200),
        ).status,
      ).toBe('APPROVED');
      const redraft = dataOf<AdminVerse>(
        await editor()
          .patch('/verses/OBA.1.3', { thought: 'Pride deceives.' })
          .expect(200),
      );
      expect(redraft).toMatchObject({ status: 'DRAFT', reviewedBy: null });
      await editor()
        .patch('/verses/OBA.1.4-5', { status: 'RETIRED' })
        .expect(200);

      // Picks and feedback.
      const userId = await newUser();
      await prisma.wordOfTheDay.createMany({
        data: [
          {
            userId,
            localDate: new Date('2026-12-01'),
            verseId: 'OBA.1.15',
            source: 'SHARED_LIST',
            signals: {},
          },
          {
            userId,
            localDate: new Date('2026-12-02'),
            verseId: 'OBA.1.15',
            source: 'SHARED_LIST',
            signals: {},
          },
        ],
      });
      await prisma.verseFeedback.createMany({
        data: [
          { userId, verseId: 'OBA.1.15', kind: 'SPOKE_TO_ME' },
          { userId, verseId: 'OBA.1.15', kind: 'SAVED' },
          { userId, verseId: 'OBA.1.3', kind: 'SKIPPED' },
        ],
      });

      const page = dataOf<AdminPage<AdminVerse>>(
        await editor().get('/verses?book=oba').expect(200),
      );
      expect(page.items.map((v) => v.id)).toEqual([
        'OBA.1.15',
        'OBA.1.3',
        'OBA.1.4-5',
      ]);
      expect(page.items[0]).toMatchObject({
        picks: 2,
        feedback: { SPOKE_TO_ME: 1, SAVED: 1, SHARED: 0, SKIPPED: 0 },
      });
      const approvedOnly = dataOf<AdminPage<AdminVerse>>(
        await editor().get('/verses?book=OBA&status=APPROVED').expect(200),
      );
      expect(approvedOnly.items.map((v) => v.id)).toEqual(['OBA.1.15']);
      const paged = dataOf<AdminPage<AdminVerse>>(
        await editor().get('/verses?book=OBA&limit=2').expect(200),
      );
      const rest = dataOf<AdminPage<AdminVerse>>(
        await editor()
          .get(`/verses?book=OBA&limit=2&cursor=${paged.nextCursor}`)
          .expect(200),
      );
      expect(rest).toEqual({
        items: [expect.objectContaining({ id: 'OBA.1.4-5' })],
        nextCursor: null,
      });

      const stats = dataOf<AdminVerseStats>(
        await editor().get('/verses/stats').expect(200),
      );
      expect(stats.total - statsBefore.total).toBe(3);
      expect(stats.byStatus.DRAFT - statsBefore.byStatus.DRAFT).toBe(1);
      expect(stats.byStatus.APPROVED - statsBefore.byStatus.APPROVED).toBe(1);
      expect(stats.byStatus.RETIRED - statsBefore.byStatus.RETIRED).toBe(1);
      expect(stats.picks.total - statsBefore.picks.total).toBe(2);
      expect(
        stats.feedback.SPOKE_TO_ME - statsBefore.feedback.SPOKE_TO_ME,
      ).toBe(1);
      expect(stats.feedback.SKIPPED - statsBefore.feedback.SKIPPED).toBe(1);
      expect(stats.spokeToMeRate).toEqual(expect.any(Number));

      expect((await auditRows('verse.create')).map((r) => r.targetId)).toEqual(
        expect.arrayContaining(VERSES),
      );
      expect(await auditRows('verse.approve')).toHaveLength(2);
      const updates = await auditRows('verse.update');
      expect(
        updates.some((r) => JSON.stringify(r.meta).includes('"to":"DRAFT"')),
      ).toBe(true);
    });
  });

  describe('app status', () => {
    it('an update shows on the public route at once, and is audited', async () => {
      const value = {
        minVersion: '2.1.0',
        maintenance: true,
        message: 'Back at noon',
        statusUrl: 'https://status.example.com',
        ios: { storeUrl: 'https://apps.apple.com/app/id1' },
      };
      // Warm the public cache first, so the update must invalidate it.
      await http().get('/v1/app-status').expect(200);
      const res = await superAdmin()
        .put('/settings/app_status', value)
        .expect(200);
      expect(dataOf<AdminAppStatus>(res)).toMatchObject({
        value,
        updatedById: staffIds.SUPER_ADMIN,
      });
      try {
        const status = dataOf<AppStatusResponse>(
          await http().get('/v1/app-status?platform=ios').expect(200),
        );
        expect(status).toEqual({
          minVersion: '2.1.0',
          maintenance: true,
          message: 'Back at noon',
          storeUrl: 'https://apps.apple.com/app/id1',
          statusUrl: 'https://status.example.com',
        });
        // Maintenance blocks the app but not the panel.
        await http().get('/v1/plans').expect(503);
        await editor().get('/plans').expect(200);
      } finally {
        await superAdmin()
          .put('/settings/app_status', {
            minVersion: '0.0.0',
            maintenance: false,
            message: null,
          })
          .expect(200);
      }
      expect(
        dataOf<AppStatusResponse>(
          await http().get('/v1/app-status').expect(200),
        ).maintenance,
      ).toBe(false);

      const bad = await superAdmin().put('/settings/app_status', {
        minVersion: 'two',
        maintenance: false,
      });
      expect([bad.status, codeOf(bad)]).toEqual([400, 'VALIDATION_FAILED']);

      const rows = await auditRows('app-status.update');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        actorId: staffIds.SUPER_ADMIN,
        targetType: 'setting',
        targetId: 'app_status',
      });
      expect(rows[0].meta).toMatchObject({
        maintenance: { to: true },
        minVersion: { to: '2.1.0' },
      });
    });
  });

  describe('engagement run now', () => {
    it('adds one run-now job to the engagement queue', async () => {
      await engagementQueue
        .remove(ENGAGEMENT_RUN_NOW_JOB_ID)
        .catch(() => undefined);
      expect(
        dataOf<QueuedJob>(
          await superAdmin().post('/engagement/run').expect(202),
        ),
      ).toEqual({ queued: true, jobId: ENGAGEMENT_RUN_NOW_JOB_ID });
      const job = await engagementQueue.getJob(ENGAGEMENT_RUN_NOW_JOB_ID);
      expect(job?.name).toBe('run-now');
      expect(job?.opts.attempts).toBe(3);
      expect(
        dataOf<QueuedJob>(
          await superAdmin().post('/engagement/run').expect(202),
        ),
      ).toEqual({ queued: false, jobId: ENGAGEMENT_RUN_NOW_JOB_ID });
      expect(await auditRows('engagement.run-now')).toHaveLength(2);
    });
  });
});

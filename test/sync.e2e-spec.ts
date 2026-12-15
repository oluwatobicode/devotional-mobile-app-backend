import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { localDateFromDb } from '../src/common/utils/dates';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { doneByDay, streakSummaryInZone } from '../src/modules/sync/streak';
import { SYNC_CLOCK } from '../src/modules/sync/sync.clock';
import type {
  PullChange,
  PullResult,
  PushResult,
} from '../src/types/sync.types';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 3.4a: POST /v1/sync/push and GET /v1/sync/pull, against the real database and
 * Redis. Each user has two "phones" (two sessions). The sync clock is pinned to
 * 2026-12-13 11:00 in Lagos (users' default time zone) unless a test moves it.
 */

jest.setTimeout(120_000);

const DOMAIN = '@sync-e2e.test';
const RUN = `e2e-sync-push-${Date.now()}`;
const NOW = new Date('2026-12-13T10:00:00.000Z');
const SERMON_ID = `${RUN}-sermon`.slice(0, 60);
const PLAN_ID = 'gospels-30';

type ErrorBody = { error: { code: string; message: string } };
type Change = { type: string; op: string; data: Record<string, unknown> };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
/** An ISO time `minutes` from the pinned now. */
const T = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000).toISOString();

const up = (type: string, data: Record<string, unknown>): Change => ({
  type,
  op: 'upsert',
  data,
});
const del = (type: string, data: Record<string, unknown>): Change => ({
  type,
  op: 'delete',
  data,
});
const dayTrack = (localDate: string, track: string) =>
  up('dayTrack', { localDate, track });
const graceDay = (localDate: string) => up('graceDay', { localDate });
let sessions = 0;
/** A finished prayer session on that day: the only thing that ticks Prayer (3.4b). */
const prayed = (date: string) =>
  up('prayerSession', {
    id: `${RUN}-ses-${++sessions}`,
    date,
    minutes: 10,
    points: 0,
    note: '',
    finishedAt: `${date}T09:00:00.000Z`,
  });

/** The row a change is about, so a list of changes can be folded into a state. */
function rowKey({
  type,
  data: d,
}: {
  type: string;
  data: Record<string, unknown>;
}): string {
  const k = (...fields: string[]) => fields.map((f) => String(d[f])).join('.');
  switch (type) {
    case 'dayTrack':
      return `${type}:${k('localDate', 'track')}`;
    case 'graceDay':
      return `${type}:${k('localDate')}`;
    case 'milestone':
      return `${type}:${k('days')}`;
    case 'chapterRead':
      return `${type}:${k('book', 'chapter')}`;
    case 'highlight':
    case 'bookmark':
      return `${type}:${k('book', 'chapter', 'verse')}`;
    case 'sermonProgress':
      return `${type}:${k('sermonId')}`;
    case 'planProgress':
      return `${type}:${k('planId')}`;
    case 'inboxItem':
    case 'prayerSession':
      return `${type}:${k('id')}`;
    default:
      return type; // preferences, biblePosition: one per user
  }
}

/** What a phone ends up with after applying pulled changes in order (ids dropped: made on the server). */
function fold(changes: PullChange[]): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const c of changes) {
    const data: Record<string, unknown> = { op: c.op, ...c.data };
    if (c.type !== 'inboxItem') delete data.id;
    state[rowKey(c)] = data;
  }
  return state;
}

describe('Sync push and pull (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let now = NOW;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const push = (token: string, changes: unknown) =>
    http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({ changes });
  const pushOk = async (token: string, changes: unknown) => {
    const res = await push(token, changes);
    expect(res.status).toBe(200);
    return dataOf<PushResult>(res);
  };
  const pull = (token: string, since = '0', limit?: number) =>
    http()
      .get('/v1/sync/pull')
      .query(limit ? { since, limit } : { since })
      .set('Authorization', `Bearer ${token}`);
  /** Pulls every page from `since`; returns the changes and the final cursor. */
  async function pullAll(
    token: string,
    since = '0',
  ): Promise<{ changes: PullChange[]; rev: string; pages: number }> {
    const changes: PullChange[] = [];
    let cursor = since;
    let pages = 0;
    for (;;) {
      const res = await pull(token, cursor).expect(200);
      const page = dataOf<PullResult>(res);
      changes.push(...page.changes);
      cursor = page.rev;
      pages++;
      if (!page.hasMore) return { changes, rev: cursor, pages };
    }
  }
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  /** A user signed in on two phones. */
  async function newUser(): Promise<{
    userId: string;
    phoneA: string;
    phoneB: string;
  }> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Sync Phone',
        passwordHash: null,
      }),
    });
    const auth = app.get(AuthService);
    const a = await auth.startSession(user, {});
    const b = await auth.startSession(user, {});
    return { userId: user.id, phoneA: a.accessToken, phoneB: b.accessToken };
  }

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SYNC_CLOCK)
      .useValue(() => now)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await cleanUsers();

    // The seed's reading plans (prisma/data/reading-plans.json) and one sermon.
    await seedReadingPlans(
      prisma,
      JSON.parse(
        readFileSync(
          join(__dirname, '../prisma/data/reading-plans.json'),
          'utf8',
        ),
      ),
    );
    await prisma.sermon.create({
      data: {
        id: SERMON_ID,
        rawTitle: 'Faith | Part 1',
        title: 'Faith',
        durationSec: 3600,
        publishedAt: NOW,
      },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await cleanUsers();
      await prisma.sermon.deleteMany({ where: { id: SERMON_ID } });
    }
    await redis?.client.flushdb();
    await app?.close();
  });

  afterEach(() => {
    now = NOW;
  });

  describe('the basics', () => {
    it('needs a session', async () => {
      await http().post('/v1/sync/push').send({ changes: [] }).expect(401);
      await http().get('/v1/sync/pull').expect(401);
    });

    it('an empty push answers the shape; a new user pulls their default preferences', async () => {
      const { phoneA } = await newUser();
      const result = await pushOk(phoneA, []);
      expect(result).toEqual({
        applied: 0,
        rejected: [],
        rev: expect.stringMatching(/^\d+$/) as string,
        streak: {
          today: '2026-12-13',
          current: 0,
          todayFull: false,
          graceDaysLeft: 2,
        },
      });
      const page = dataOf<PullResult>(await pull(phoneA).expect(200));
      expect(page.hasMore).toBe(false);
      expect(page.rev).toBe(result.rev);
      expect(page.changes).toEqual([
        {
          type: 'preferences',
          op: 'upsert',
          rev: result.rev,
          data: expect.objectContaining({
            tracks: ['bible', 'prayer'],
            quietTime: 'morning',
            // Defaults lose to any edit from a phone.
            updatedAt: new Date(0).toISOString(),
          }) as object,
        },
      ]);
    });

    it('refuses more than 500 changes, and a body that isn’t a list', async () => {
      const { phoneA } = await newUser();
      const res = await push(
        phoneA,
        Array.from({ length: 501 }, () => dayTrack('2026-12-13', 'bible')),
      );
      expectError(res, 400, 'VALIDATION_FAILED');
      expect(errorOf(res).message).toBe(
        'Please send at most 500 changes at a time.',
      );
      expectError(await push(phoneA, 'nope'), 400, 'VALIDATION_FAILED');
      await pushOk(
        phoneA,
        Array.from({ length: 500 }, () => dayTrack('2026-12-13', 'bible')),
      );
    });

    it('refuses a bad since', async () => {
      const { phoneA } = await newUser();
      expectError(await pull(phoneA, '-1'), 400, 'VALIDATION_FAILED');
      expectError(await pull(phoneA, 'abc'), 400, 'VALIDATION_FAILED');
    });
  });

  describe('two phones', () => {
    it('both push, both pull, and they end in the same state', async () => {
      const { userId, phoneA, phoneB } = await newUser();

      const a = await pushOk(phoneA, [
        up('preferences', {
          tracks: ['bible', 'prayer', 'sermons'],
          theme: 'dark',
          // the app's longest preset is 6 hours
          prayerSettings: {
            minutes: 360,
            splitRounds: false,
            gentleBell: true,
            keepScreenOn: true,
          },
          updatedAt: T(-30),
        }),
        dayTrack('2026-12-12', 'bible'),
        dayTrack('2026-12-13', 'sermons'),
        graceDay('2026-12-11'),
        up('milestone', { days: 7 }),
        up('chapterRead', { book: 'JHN', chapter: 3, lastReadAt: T(-20) }),
        up('biblePosition', { book: 'JHN', chapter: 4, updatedAt: T(-20) }),
        up('highlight', {
          book: 'JHN',
          chapter: 3,
          verse: 16,
          color: 'tint-green',
          at: T(-20),
        }),
        up('bookmark', { book: 'PSA', chapter: 23, verse: 1, at: T(-20) }),
        up('sermonProgress', {
          sermonId: SERMON_ID,
          positionSec: 600,
          updatedAt: T(-20),
        }),
        up('planProgress', {
          planId: PLAN_ID,
          startedAt: T(-5000),
          done: [1, 2],
          active: true,
          updatedAt: T(-20),
        }),
      ]);
      expect(a).toMatchObject({ applied: 11, rejected: [] });

      // Phone B was offline: some of the same, some newer, some older.
      const b = await pushOk(phoneB, [
        up('preferences', { quietTime: 'evening', updatedAt: T(-10) }),
        dayTrack('2026-12-12', 'bible'),
        dayTrack('2026-12-12', 'sermons'),
        up('chapterRead', { book: 'JHN', chapter: 3, firstReadAt: T(-900) }),
        up('chapterRead', { book: 'ROM', chapter: 8 }),
        up('biblePosition', { book: 'ROM', chapter: 8, updatedAt: T(-40) }),
        up('highlight', {
          book: 'JHN',
          chapter: 3,
          verse: 16,
          color: 'tint-bible',
          at: T(-5),
        }),
        up('sermonProgress', {
          sermonId: SERMON_ID,
          positionSec: 30,
          watchedAt: T(-60),
          updatedAt: T(-60),
        }),
        up('planProgress', {
          planId: PLAN_ID,
          startedAt: T(-5000),
          done: [1],
          active: true,
          updatedAt: T(-25),
        }),
      ]);
      expect(b).toMatchObject({ applied: 9, rejected: [] });
      expect(BigInt(b.rev)).toBeGreaterThan(BigInt(a.rev));

      const fromA = await pullAll(phoneA);
      const fromB = await pullAll(phoneB);
      expect(fromA.rev).toBe(b.rev);
      expect(fromB.rev).toBe(b.rev);
      const state = fold(fromA.changes);
      expect(fold(fromB.changes)).toEqual(state);

      // Revs strictly increase; each row appears once.
      const revs = fromA.changes.map((c) => BigInt(c.rev));
      expect(revs).toEqual([...revs].sort((x, y) => (x < y ? -1 : 1)));
      expect(new Set(fromA.changes.map(rowKey)).size).toBe(
        fromA.changes.length,
      );

      expect(state).toMatchObject({
        preferences: {
          tracks: ['bible', 'prayer', 'sermons'],
          // Only B's fields changed (newer), A's stay.
          theme: 'dark',
          quietTime: 'evening',
          updatedAt: T(-10),
        },
        'dayTrack:2026-12-12.bible': { op: 'upsert', track: 'bible' },
        'dayTrack:2026-12-12.sermons': { op: 'upsert' },
        'dayTrack:2026-12-13.sermons': { op: 'upsert' },
        'graceDay:2026-12-11': { op: 'upsert' },
        'milestone:7': { op: 'upsert', days: 7 },
        'chapterRead:JHN.3': {
          firstReadAt: T(-900),
          lastReadAt: T(-20),
        },
        'chapterRead:ROM.8': { op: 'upsert' },
        // A's position is newer than B's.
        biblePosition: { book: 'JHN', chapter: 4, updatedAt: T(-20) },
        // B's colour is newer than A's.
        'highlight:JHN.3.16': {
          op: 'upsert',
          color: 'tint-bible',
          at: T(-5),
        },
        'bookmark:PSA.23.1': { op: 'upsert', at: T(-20) },
        // A's position is newer; B's "watched" is kept anyway.
        [`sermonProgress:${SERMON_ID}`]: {
          positionSec: 600,
          watchedAt: T(-60),
          updatedAt: T(-20),
        },
        [`planProgress:${PLAN_ID}`]: { done: [1, 2], active: true },
        // The milestone's badge, made by the server (block 4.3).
        [`inboxItem:srv-milestone-7-${userId}`]: {
          op: 'upsert',
          title: 'New badge: 7-day streak',
          read: false,
        },
      });
      expect(Object.keys(state)).toHaveLength(14);

      // Pulling on from its own cursor, phone A gets only what changed since.
      const again = await pullAll(phoneA, fromA.rev);
      expect(again.changes).toEqual([]);
      expect(again.rev).toBe(fromA.rev);
    });

    it('a delete on one phone isn’t undone by the other’s older update', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const verse = { book: 'JHN', chapter: 3, verse: 16 };
      const mark = { book: 'PSA', chapter: 23, verse: 1 };
      await pushOk(phoneA, [
        up('highlight', { ...verse, color: 'tint-green', at: T(-30) }),
        up('bookmark', { ...mark, at: T(-30) }),
      ]);
      const { rev: cursorB } = await pullAll(phoneB);

      // A removes both; B, offline, recoloured / re-saved them earlier than that.
      await pushOk(phoneA, [
        del('highlight', { ...verse, at: T(-5) }),
        del('bookmark', { ...mark, at: T(-5) }),
      ]);
      const late = await pushOk(phoneB, [
        up('highlight', { ...verse, color: 'tint-bible', at: T(-10) }),
        up('bookmark', { ...mark, at: T(-10) }),
      ]);
      expect(late).toMatchObject({ applied: 2, rejected: [] });

      const rows = await prisma.highlight.findMany({ where: { userId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        color: 'TINT_GREEN',
        deletedAt: new Date(T(-5)),
      });

      // B's pull brings the tombstones.
      const fromB = await pullAll(phoneB, cursorB);
      expect(fold(fromB.changes)).toEqual({
        'highlight:JHN.3.16': { op: 'delete', ...verse, at: T(-5) },
        'bookmark:PSA.23.1': { op: 'delete', ...mark, at: T(-5) },
      });
      // Both phones agree from scratch too.
      expect(fold((await pullAll(phoneA)).changes)).toEqual(
        fold((await pullAll(phoneB)).changes),
      );

      // A newer edit does bring the highlight back.
      await pushOk(phoneB, [
        up('highlight', { ...verse, color: 'tint-sermon', at: T(-1) }),
      ]);
      expect(
        await prisma.highlight.findFirst({ where: { userId } }),
      ).toMatchObject({ color: 'TINT_SERMON', deletedAt: null });
    });

    it('concurrent pushes from both phones are applied one after the other', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const chapters = (book: string, n: number) =>
        Array.from({ length: n }, (_, i) =>
          up('chapterRead', { book, chapter: i + 1 }),
        );
      // Overlapping: both send Psalms 1–100; A also sends Isaiah, B Jeremiah.
      const changesA = [
        ...chapters('PSA', 100),
        ...chapters('ISA', 66),
        dayTrack('2026-12-13', 'bible'),
        up('biblePosition', { book: 'ISA', chapter: 1, updatedAt: T(-2) }),
      ];
      const changesB = [
        ...chapters('JER', 52),
        ...chapters('PSA', 100),
        dayTrack('2026-12-13', 'bible'),
        prayed('2026-12-13'),
        up('biblePosition', { book: 'JER', chapter: 1, updatedAt: T(-1) }),
      ];

      const [a, b] = await Promise.all([
        pushOk(phoneA, changesA),
        pushOk(phoneB, changesB),
      ]);
      expect(a).toMatchObject({ applied: changesA.length, rejected: [] });
      expect(b).toMatchObject({ applied: changesB.length, rejected: [] });
      // Serialized: the one that went second saw the first one's rows.
      expect(a.rev).not.toBe(b.rev);
      const last = BigInt(a.rev) > BigInt(b.rev) ? a : b;
      expect(last.streak.todayFull).toBe(true);

      expect(await prisma.chapterRead.count({ where: { userId } })).toBe(
        100 + 66 + 52,
      );
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(2);
      expect(
        await prisma.biblePosition.findUnique({ where: { userId } }),
      ).toMatchObject({ book: 'JER' });

      const fromA = await pullAll(phoneA);
      expect(fromA.rev).toBe(last.rev);
      expect(fold(fromA.changes)).toEqual(
        fold((await pullAll(phoneB)).changes),
      );
    });

    it('a phone pulling while the other pushes never skips a row (revs interleave across users)', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const other = await newUser();
      const batch = (book: string, n: number) =>
        Array.from({ length: n }, (_, i) =>
          up('chapterRead', { book, chapter: i + 1 }),
        );

      // B pulls page by page from its cursor, over and over, while A and another user
      // push big batches at the same time (taking revs from the same sequence).
      let cursor = '0';
      const seen: PullChange[] = [];
      let pushing = true;
      // Paced, so it stays under the pull rate limit (120 a minute).
      const puller = (async () => {
        for (let i = 0; pushing && i < 80; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          const page = dataOf<PullResult>(
            await pull(phoneB, cursor, 50).expect(200),
          );
          seen.push(...page.changes);
          cursor = page.rev;
        }
      })();
      await Promise.all([
        pushOk(phoneA, batch('PSA', 150)),
        pushOk(other.phoneA, batch('PSA', 150)),
        pushOk(phoneA, batch('ISA', 66)),
        pushOk(other.phoneA, batch('ISA', 66)),
        pushOk(phoneA, batch('GEN', 50)),
      ]);
      pushing = false;
      await puller;
      const rest = await pullAll(phoneB, cursor);
      seen.push(...rest.changes);

      // Every row of this user, exactly once, none of the other user's.
      expect(seen.filter((c) => c.type === 'chapterRead')).toHaveLength(
        150 + 66 + 50,
      );
      expect(new Set(seen.map(rowKey)).size).toBe(seen.length);
      expect(seen.length).toBe(
        (await prisma.chapterRead.count({ where: { userId } })) + 1,
      );
    });
  });

  describe('dates', () => {
    it('days outside the window are refused; the rest of the batch still applies', async () => {
      const { userId, phoneA } = await newUser();
      const result = await pushOk(phoneA, [
        dayTrack('2026-12-09', 'bible'),
        dayTrack('2026-12-10', 'bible'),
        dayTrack('2026-12-13', 'bible'),
        dayTrack('2026-12-14', 'bible'),
        dayTrack('2026-12-15', 'bible'),
        graceDay('2026-12-01'),
        { type: 'fastingLog', op: 'upsert', data: { text: 'later' } },
        { op: 'upsert' },
        up('dayTrack', { localDate: '2026-13-01', track: 'bible' }),
        up('highlight', { book: 'JHN', chapter: 22, verse: 1, at: T(0) }),
      ]);
      expect(result.applied).toBe(3);
      expect(result.rejected).toEqual([
        {
          index: 0,
          type: 'dayTrack',
          id: '2026-12-09:bible',
          reason: 'DATE_TOO_OLD',
          message: 'That day is too far back to change now.',
        },
        {
          index: 4,
          type: 'dayTrack',
          id: '2026-12-15:bible',
          reason: 'DATE_IN_FUTURE',
          message:
            'That day hasn’t happened yet. Please check the date on your phone.',
        },
        {
          index: 5,
          type: 'graceDay',
          id: '2026-12-01',
          reason: 'DATE_TOO_OLD',
          message: 'That day is too far back to change now.',
        },
        expect.objectContaining({
          index: 6,
          type: 'fastingLog',
          reason: 'UNKNOWN_CHANGE_TYPE',
        }),
        expect.objectContaining({
          index: 7,
          type: null,
          reason: 'VALIDATION_FAILED',
        }),
        expect.objectContaining({
          index: 8,
          reason: 'VALIDATION_FAILED',
          message: 'Please use a date like 2026-12-13.',
        }),
        expect.objectContaining({
          index: 9,
          reason: 'VALIDATION_FAILED',
        }),
      ]);
      const days = await prisma.dayTrack.findMany({
        where: { userId },
        orderBy: { localDate: 'asc' },
      });
      expect(days.map((d) => localDateFromDb(d.localDate))).toEqual([
        '2026-12-10',
        '2026-12-13',
        '2026-12-14',
      ]);
    });

    it('the window follows the user’s time zone', async () => {
      const { userId, phoneA } = await newUser();
      await prisma.user.update({
        where: { id: userId },
        data: { timezone: 'Pacific/Kiritimati' }, // UTC+14: already the 14th
      });
      const result = await pushOk(phoneA, [
        dayTrack('2026-12-15', 'bible'),
        dayTrack('2026-12-10', 'bible'),
      ]);
      expect(result.streak.today).toBe('2026-12-14');
      expect(result.rejected).toEqual([
        expect.objectContaining({ index: 1, reason: 'DATE_TOO_OLD' }),
      ]);
    });

    it('a phone clock more than 5 minutes fast is refused with CLOCK_AHEAD, and a real edit still wins', async () => {
      const { userId, phoneA } = await newUser();
      const res = await pushOk(phoneA, [
        up('biblePosition', { book: 'GEN', chapter: 1, updatedAt: T(120) }),
      ]);
      expect(res.rejected).toEqual([
        expect.objectContaining({ index: 0, reason: 'CLOCK_AHEAD' }),
      ]);
      expect(
        await prisma.biblePosition.findUnique({ where: { userId } }),
      ).toBeNull();
      now = new Date(NOW.getTime() + 60_000);
      await pushOk(phoneA, [
        up('biblePosition', { book: 'GEN', chapter: 2, updatedAt: T(1) }),
      ]);
      expect(
        await prisma.biblePosition.findUnique({ where: { userId } }),
      ).toMatchObject({ chapter: 2 });
    });
  });

  describe('pushing the same batch twice changes nothing', () => {
    it('same rev, no duplicates, nothing new to pull', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const inboxId = `srv-${RUN}-${counter}`;
      await prisma.inboxItem.create({
        data: {
          id: inboxId,
          userId,
          title: 'Ada nudged you',
          body: 'Time to pray',
          href: '/circles',
        },
      });
      const batch = [
        up('preferences', { theme: 'light', updatedAt: T(-1) }),
        dayTrack('2026-12-13', 'bible'),
        graceDay('2026-12-12'),
        up('milestone', { days: 30 }),
        up('chapterRead', { book: 'GEN', chapter: 1, lastReadAt: T(-3) }),
        up('biblePosition', { book: 'GEN', chapter: 2, updatedAt: T(-2) }),
        up('highlight', {
          book: 'GEN',
          chapter: 1,
          verse: 1,
          color: 'tint-prayer',
          at: T(-2),
        }),
        del('highlight', { book: 'GEN', chapter: 1, verse: 2, at: T(-2) }),
        up('bookmark', { book: 'GEN', chapter: 1, verse: 3, at: T(-2) }),
        up('sermonProgress', {
          sermonId: SERMON_ID,
          positionSec: 12,
          watchedAt: T(-2),
          updatedAt: T(-2),
        }),
        up('planProgress', {
          planId: PLAN_ID,
          startedAt: T(-100),
          done: [1],
          updatedAt: T(-2),
        }),
        up('inboxItem', { id: inboxId, readAt: T(-2) }),
      ];
      const first = await pushOk(phoneA, batch);
      expect(first).toMatchObject({ applied: batch.length, rejected: [] });
      const counts = async () => ({
        dayTrack: await prisma.dayTrack.count({ where: { userId } }),
        graceDay: await prisma.graceDay.count({ where: { userId } }),
        highlight: await prisma.highlight.count({ where: { userId } }),
        bookmark: await prisma.bookmark.count({ where: { userId } }),
        chapterRead: await prisma.chapterRead.count({ where: { userId } }),
      });
      const before = await counts();

      const second = await pushOk(phoneA, batch);
      expect(second).toEqual(first);
      // From the other phone too, a day later: still nothing changes.
      now = new Date(NOW.getTime() + 24 * 3600_000);
      const third = await pushOk(phoneB, batch);
      expect(third.rev).toBe(first.rev);
      expect(third.rejected).toEqual([]);
      expect(await counts()).toEqual(before);
      expect((await pullAll(phoneA, first.rev)).changes).toEqual([]);
    });
  });

  describe('grace days', () => {
    it('two a month, counted in the month they are spent (the day after the day covered)', async () => {
      const { phoneA } = await newUser();
      const result = await pushOk(phoneA, [
        graceDay('2026-12-10'),
        graceDay('2026-12-11'),
        graceDay('2026-12-12'),
      ]);
      expect(result.applied).toBe(2);
      expect(result.rejected).toEqual([
        {
          index: 2,
          type: 'graceDay',
          id: '2026-12-12',
          reason: 'GRACE_DAY_LIMIT',
          message: 'You’ve already used both grace days for that month.',
        },
      ]);
      expect(result.streak.graceDaysLeft).toBe(0);
    });

    it('on 1 January a grace day for 31 December counts against January, as in the app', async () => {
      const { userId, phoneA } = await newUser();
      // December already has two (older than the window, so put in directly).
      for (const day of ['2026-12-05', '2026-12-20']) {
        await prisma.graceDay.create({
          data: {
            id: `${userId}-${day}`,
            userId,
            localDate: new Date(`${day}T00:00:00Z`),
          },
        });
      }
      now = new Date('2027-01-01T10:00:00.000Z');
      const result = await pushOk(phoneA, [
        graceDay('2026-12-31'),
        // Covering the 30th means it was spent on the 31st: December, now full.
        graceDay('2026-12-30'),
      ]);
      expect(result.applied).toBe(1);
      expect(result.rejected).toEqual([
        expect.objectContaining({ index: 1, reason: 'GRACE_DAY_LIMIT' }),
      ]);
      expect(result.streak).toMatchObject({
        today: '2027-01-01',
        graceDaysLeft: 2,
      });
    });
  });

  describe('streak', () => {
    it('matches the 3.1 rules for the user’s plan and time zone', async () => {
      const { userId, phoneA } = await newUser();
      const changes = [
        up('preferences', { tracks: ['bible', 'prayer'], updatedAt: T(-1) }),
        dayTrack('2026-12-10', 'bible'),
        prayed('2026-12-10'),
        graceDay('2026-12-11'),
        dayTrack('2026-12-12', 'bible'),
        prayed('2026-12-12'),
        dayTrack('2026-12-13', 'bible'),
      ];
      const first = await pushOk(phoneA, changes);
      expect(first.streak).toEqual({
        today: '2026-12-13',
        current: 3,
        todayFull: false,
        graceDaysLeft: 1,
      });

      const second = await pushOk(phoneA, [prayed('2026-12-13')]);
      const days = await prisma.dayTrack.findMany({ where: { userId } });
      const graces = await prisma.graceDay.findMany({ where: { userId } });
      const expected = streakSummaryInZone(
        {
          plan: ['BIBLE', 'PRAYER'],
          done: doneByDay(
            days.map((d) => ({
              localDate: localDateFromDb(d.localDate),
              track: d.track,
            })),
          ),
          graceUsed: graces.map((g) => localDateFromDb(g.localDate)),
        },
        'Africa/Lagos',
        NOW,
      );
      expect(second.streak).toEqual(expected);
      expect(second.streak).toMatchObject({ current: 4, todayFull: true });

      // Adding a track to the plan: today is no longer full.
      const third = await pushOk(phoneA, [
        up('preferences', {
          tracks: ['bible', 'prayer', 'sermons'],
          updatedAt: T(0),
        }),
      ]);
      // No day had sermons, so no day is full now; only the grace day is covered.
      expect(third.streak).toMatchObject({ current: 0, todayFull: false });
    });
  });

  describe('pull', () => {
    it('pages 1,000 rows at a time with hasMore, in rev order', async () => {
      const { phoneA } = await newUser();
      const all = Object.entries({
        PSA: 150,
        ISA: 66,
        JER: 52,
        EZK: 48,
        GEN: 50,
        EXO: 40,
        LEV: 27,
        NUM: 36,
        DEU: 34,
        JOB: 42,
        PRO: 31,
        MAT: 28,
        LUK: 24,
        ACT: 28,
        JHN: 21,
        '1SA': 31,
        '2SA': 24,
        '1KI': 22,
        '2KI': 25,
        '1CH': 29,
        '2CH': 36,
        MRK: 16,
        ROM: 16,
        REV: 22,
        DAN: 12,
        HOS: 14,
        ZEC: 14,
        JDG: 21,
        JOS: 24,
        EST: 10,
        NEH: 13,
        EZR: 10,
        HEB: 13,
        '1CO': 16,
        '2CO': 13,
        ECC: 12,
        LAM: 5,
        AMO: 9,
        MIC: 7,
        GAL: 6,
        EPH: 6,
      }).flatMap(([book, n]) =>
        Array.from({ length: n }, (_, i) =>
          up('chapterRead', { book, chapter: i + 1 }),
        ),
      );
      const rows = all.slice(0, 1100);
      expect(rows).toHaveLength(1100);
      for (let i = 0; i < rows.length; i += 500) {
        await pushOk(phoneA, rows.slice(i, i + 500));
      }

      const first = dataOf<PullResult>(await pull(phoneA).expect(200));
      expect(first.changes).toHaveLength(1000);
      expect(first.hasMore).toBe(true);
      expect(first.rev).toBe(first.changes[999].rev);
      const second = dataOf<PullResult>(
        await pull(phoneA, first.rev).expect(200),
      );
      // 1,100 chapters + the preferences row from sign-up.
      expect(second.changes).toHaveLength(101);
      expect(second.hasMore).toBe(false);
      const revs = [...first.changes, ...second.changes].map((c) =>
        BigInt(c.rev),
      );
      expect(new Set(revs).size).toBe(1101);
      for (let i = 1; i < revs.length; i++) {
        expect(revs[i]).toBeGreaterThan(revs[i - 1]);
      }

      // A smaller page size works the same way.
      const small = dataOf<PullResult>(
        await pull(phoneA, first.rev, 1).expect(200),
      );
      expect(small.changes).toEqual([second.changes[0]]);
      expect(small.hasMore).toBe(true);
    });

    it('another user’s data never appears in a pull', async () => {
      const mine = await newUser();
      const theirs = await newUser();
      await pushOk(theirs.phoneA, [
        dayTrack('2026-12-13', 'bible'),
        up('highlight', {
          book: 'JHN',
          chapter: 1,
          verse: 1,
          color: 'tint-green',
          at: T(-1),
        }),
        up('biblePosition', { book: 'JHN', chapter: 1, updatedAt: T(-1) }),
      ]);
      await prisma.inboxItem.create({
        data: {
          id: `srv-${RUN}-theirs`,
          userId: theirs.userId,
          title: 'Hi',
          body: 'For them',
          href: '/',
        },
      });
      await pushOk(mine.phoneA, [dayTrack('2026-12-12', 'bible')]);

      const { changes } = await pullAll(mine.phoneB);
      expect(changes.map((c) => c.type).sort()).toEqual([
        'dayTrack',
        'preferences',
      ]);
      expect(changes[0].data).not.toHaveProperty('userId');

      // Their inbox item can't be marked read by me either.
      const res = await pushOk(mine.phoneA, [
        up('inboxItem', { id: `srv-${RUN}-theirs`, readAt: T(-1) }),
      ]);
      expect(res.rejected).toEqual([
        expect.objectContaining({ reason: 'UNKNOWN_INBOX_ITEM' }),
      ]);
    });

    it('returns server inbox items in the app’s shape, with read state', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const id = `srv-${RUN}-inbox`;
      await prisma.inboxItem.create({
        data: {
          id,
          userId,
          title: 'Joined',
          body: 'Ada joined your circle',
          href: '/circles/1',
          avatar: { letter: 'A', color: 'bg-track-prayer' },
          kind: 'invite',
          createdAt: NOW,
        },
      });
      await pushOk(phoneA, [up('inboxItem', { id, dismissedAt: T(-1) })]);
      const { changes } = await pullAll(phoneB);
      expect(changes.find((c) => c.type === 'inboxItem')).toMatchObject({
        op: 'upsert',
        data: {
          id,
          title: 'Joined',
          body: 'Ada joined your circle',
          href: '/circles/1',
          avatar: { letter: 'A', color: 'bg-track-prayer' },
          kind: 'invite',
          createdAt: NOW.toISOString(),
          read: false,
          readAt: null,
          dismissedAt: T(-1),
        },
      });
    });

    it('refuses an unknown sermon or plan without failing the batch', async () => {
      const { phoneA } = await newUser();
      const result = await pushOk(phoneA, [
        up('sermonProgress', {
          sermonId: 'not-a-sermon',
          positionSec: 1,
          updatedAt: T(-1),
        }),
        up('planProgress', {
          planId: 'not-a-plan',
          startedAt: T(-1),
          done: [],
          updatedAt: T(-1),
        }),
        dayTrack('2026-12-13', 'sermons'),
      ]);
      expect(result.applied).toBe(1);
      expect(result.rejected.map((r) => r.reason)).toEqual([
        'UNKNOWN_SERMON',
        'UNKNOWN_PLAN',
      ]);
    });

    it('a client id already used by another user is refused, not overwritten', async () => {
      const a = await newUser();
      const b = await newUser();
      const id = `shared-${counter}-${Date.now()}`;
      await pushOk(a.phoneA, [
        up('dayTrack', { id, localDate: '2026-12-13', track: 'bible' }),
      ]);
      const res = await pushOk(b.phoneA, [
        up('dayTrack', { id, localDate: '2026-12-13', track: 'bible' }),
        dayTrack('2026-12-13', 'sermons'),
      ]);
      expect(res.applied).toBe(1);
      expect(res.rejected).toEqual([
        expect.objectContaining({ index: 0, reason: 'ID_TAKEN' }),
      ]);
      expect(await prisma.dayTrack.findUnique({ where: { id } })).toMatchObject(
        { userId: a.userId },
      );
    });
  });

  describe('body size', () => {
    it('/sync/push takes a body up to 2 MB; over that is 413', async () => {
      const { phoneA } = await newUser();
      // Unknown keys are dropped, so padding makes a big but valid body.
      const pad = 'x'.repeat(3_800);
      const big = Array.from({ length: 500 }, (_, i) =>
        up('chapterRead', {
          book: 'PSA',
          chapter: (i % 150) + 1,
          pad,
        }),
      );
      const bytes = Buffer.byteLength(JSON.stringify({ changes: big }));
      expect(bytes).toBeGreaterThan(1_900_000);
      expect(bytes).toBeLessThan(2 * 1024 * 1024);
      const ok = await pushOk(phoneA, big);
      expect(ok.applied).toBe(500);

      const tooBig = Array.from({ length: 500 }, () =>
        up('chapterRead', { book: 'PSA', chapter: 1, pad: 'x'.repeat(4_300) }),
      );
      expectError(await push(phoneA, tooBig), 413, 'PAYLOAD_TOO_LARGE');
    });

    it('everything else keeps the 100 KB limit', async () => {
      const { phoneA } = await newUser();
      const body = { name: 'x'.repeat(101 * 1024) };
      expectError(
        await http()
          .patch('/v1/me')
          .set('Authorization', `Bearer ${phoneA}`)
          .send(body),
        413,
        'PAYLOAD_TOO_LARGE',
      );
      expectError(
        await http()
          .post('/v1/auth/sign-in')
          .set('X-Forwarded-For', '10.34.0.1')
          .send({ email: `a${DOMAIN}`, password: 'x'.repeat(101 * 1024) }),
        413,
        'PAYLOAD_TOO_LARGE',
      );
      // A path that only starts the same way isn't raised either.
      expect(
        (
          await http()
            .post('/v1/sync/pushx')
            .set('Authorization', `Bearer ${phoneA}`)
            .send(body)
        ).status,
      ).toBe(413);
    });
  });
});

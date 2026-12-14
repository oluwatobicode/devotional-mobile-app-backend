import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import {
  type LocalDate,
  addDays,
  daysBetween,
  localDateFromDb,
} from '../src/common/utils/dates';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { MAX_CHANGES_PER_PUSH } from '../src/modules/sync/dto/sync.dto';
import {
  canAddGraceDay,
  doneByDay,
  streakSummary,
  streakSummaryInZone,
} from '../src/modules/sync/streak';
import { SYNC_CLOCK } from '../src/modules/sync/sync.clock';
import { IMPORT_WINDOW_MS } from '../src/modules/sync/sync.service';
import type { PullResult, PushResult } from '../src/types/sync.types';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 3.5: the first sign-in upload (`X-Sync-Import: initial`), against the real database
 * and Redis. The sync clock is pinned to 2026-12-13 11:00 in Lagos unless a test moves it.
 */

jest.setTimeout(180_000);

const DOMAIN = '@sync-import-e2e.test';
const RUN = `e2e-sync-import-${Date.now()}`;
const NOW = new Date('2026-12-13T10:00:00.000Z');
const TODAY = '2026-12-13';
const HOUR = 60 * 60_000;

type ErrorBody = { error: { code: string; message: string } };
type Change = { type: string; op: string; data: Record<string, unknown> };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
const at = (ms: number) => new Date(NOW.getTime() + ms);

const up = (type: string, data: Record<string, unknown>): Change => ({
  type,
  op: 'upsert',
  data,
});
const dayTrack = (localDate: string, track: string) =>
  up('dayTrack', { localDate, track });
const graceDay = (localDate: string) => up('graceDay', { localDate });
let sessionCount = 0;
const prayed = (date: string) =>
  up('prayerSession', {
    id: `${RUN}-ses-${++sessionCount}`,
    date,
    minutes: 10,
    points: 1,
    note: '',
    finishedAt: `${date}T08:00:00.000Z`,
  });

/** Splits into pushes of at most 500, as the app sends a large upload. */
const chunks = <T>(list: T[], size = MAX_CHANGES_PER_PUSH): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size),
  );

describe('Sync: first sign-in upload (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let now = NOW;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const push = (token: string, changes: unknown, header?: string) => {
    const req = http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`);
    if (header !== undefined) req.set('X-Sync-Import', header);
    return req.send({ changes });
  };
  const pushOk = async (token: string, changes: unknown, header?: string) => {
    const res = await push(token, changes, header);
    expect(res.status).toBe(200);
    return dataOf<PushResult>(res);
  };
  const importOk = (token: string, changes: unknown) =>
    pushOk(token, changes, 'initial');
  const pullPage = async (token: string) =>
    dataOf<PullResult>(
      await http()
        .get('/v1/sync/pull')
        .query({ since: '0' })
        .set('Authorization', `Bearer ${token}`)
        .expect(200),
    );
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });
  const importAt = async (userId: string) =>
    (
      await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { localImportAt: true },
      })
    ).localImportAt;
  /** Every synced row count of this user, to prove a refused push wrote nothing. */
  const counts = async (userId: string) => ({
    dayTrack: await prisma.dayTrack.count({ where: { userId } }),
    graceDay: await prisma.graceDay.count({ where: { userId } }),
    prayerSession: await prisma.prayerSession.count({ where: { userId } }),
    prayerPoint: await prisma.prayerPoint.count({ where: { userId } }),
    highlight: await prisma.highlight.count({ where: { userId } }),
  });

  async function newUser(): Promise<{
    userId: string;
    phoneA: string;
    phoneB: string;
  }> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Import Phone',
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
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  afterEach(() => {
    now = NOW;
  });

  describe('a year of history', () => {
    /**
     * A long-time offline user: 365 days ending today, plan bible + prayer + sermons.
     * - Every day is done, except one missed day a month (the 15th) covered by a grace day.
     * - 2026-03-20 was missed with no grace day: the streak restarts the day after.
     * - January 2026 also has a third grace day the app wouldn't have allowed (sent first).
     * - Prayer: ticks without sessions (older app versions) for most of the year; the last 30
     *   days have finished sessions instead, which tick Prayer themselves.
     * - Some prayer points and highlights.
     */
    const PLAN = ['bible', 'prayer', 'sermons'];
    const FIRST = addDays(TODAY, -364);
    const BREAK = '2026-03-20';
    const EXTRA_GRACE = '2026-01-25';
    const days: LocalDate[] = Array.from({ length: 365 }, (_, i) =>
      addDays(FIRST, i),
    );
    const isGraceDay = (d: LocalDate) =>
      d.endsWith('-15') || d === '2026-01-05';
    const missed = (d: LocalDate) => isGraceDay(d) || d === BREAK;

    function history(): {
      changes: Change[];
      done: Record<string, string[]>;
      graceUsed: string[];
    } {
      const changes: Change[] = [
        up('preferences', { tracks: PLAN, updatedAt: NOW.toISOString() }),
      ];
      const done: Record<string, string[]> = {};
      const graceUsed: string[] = [];
      for (const d of days) {
        if (missed(d)) continue;
        done[d] = PLAN;
        changes.push(dayTrack(d, 'bible'), dayTrack(d, 'sermons'));
        changes.push(
          daysBetween(d, TODAY) < 30 ? prayed(d) : dayTrack(d, 'prayer'),
        );
      }
      // Grace days, listed newest first (the app's order doesn't matter).
      for (const d of [...days].reverse()) {
        if (isGraceDay(d)) changes.push(graceDay(d));
      }
      changes.push(graceDay(EXTRA_GRACE));
      for (const d of days.filter(isGraceDay)) {
        if (canAddGraceDay(graceUsed, d)) graceUsed.push(d);
      }
      for (let i = 0; i < 6; i++) {
        changes.push(
          up('prayerPoint', {
            id: `${RUN}-pt-${i}`,
            text: `Prayer point ${i}`,
            verses: [{ ref: 'James 1:5', suggested: true }],
            createdAt: `${addDays(FIRST, i * 40)}T07:00:00.000Z`,
            updatedAt: `${addDays(FIRST, i * 40)}T07:00:00.000Z`,
          }),
          up('highlight', {
            book: 'PSA',
            chapter: 23,
            verse: i + 1,
            color: 'tint-green',
            at: `${addDays(FIRST, i * 50)}T07:00:00.000Z`,
          }),
        );
      }
      return { changes, done, graceUsed };
    }

    it('imports across several pushes of 500; old dates are accepted; the streak matches streak.ts', async () => {
      const { userId, phoneA } = await newUser();
      const { changes, done, graceUsed } = history();
      const batches = chunks(changes);
      expect(batches.length).toBeGreaterThanOrEqual(3);

      const results: PushResult[] = [];
      for (const batch of batches) results.push(await importOk(phoneA, batch));

      // Only January's third grace day is refused (the 5th and 15th came first by date).
      const rejected = results.flatMap((r) => r.rejected);
      expect(rejected).toEqual([
        expect.objectContaining({
          type: 'graceDay',
          id: EXTRA_GRACE,
          reason: 'GRACE_DAY_LIMIT',
        }),
      ]);
      expect(results.reduce((n, r) => n + r.applied, 0)).toBe(
        changes.length - 1,
      );
      expect(graceUsed).not.toContain(EXTRA_GRACE);

      // Every day is in the database, the oldest a year back.
      const rows = await prisma.dayTrack.findMany({ where: { userId } });
      const stored = doneByDay(
        rows.map((d) => ({
          localDate: localDateFromDb(d.localDate),
          track: d.track,
        })),
      );
      expect(Object.keys(stored).sort()).toEqual(Object.keys(done).sort());
      expect(Object.keys(stored).sort()[0]).toBe(FIRST);
      expect(rows).toHaveLength(Object.keys(done).length * 3);
      // Sessions 4–29 days back ticked Prayer (outside the normal window).
      expect(stored[addDays(TODAY, -20)]).toContain('PRAYER');
      const graces = await prisma.graceDay.findMany({ where: { userId } });
      expect(graces.map((g) => localDateFromDb(g.localDate)).sort()).toEqual(
        [...graceUsed].sort(),
      );
      expect(await prisma.prayerPoint.count({ where: { userId } })).toBe(6);
      expect(await prisma.highlight.count({ where: { userId } })).toBe(6);

      // The streak: from the day after the break to today, as streak.ts counts the phone's data.
      const last = results.at(-1)!;
      expect(last.streak).toEqual(
        streakSummary({ plan: PLAN, done, graceUsed }, TODAY),
      );
      expect(last.streak).toEqual(
        streakSummaryInZone(
          {
            plan: ['BIBLE', 'PRAYER', 'SERMONS'],
            done: stored,
            graceUsed: graces.map((g) => localDateFromDb(g.localDate)),
          },
          'Africa/Lagos',
          NOW,
        ),
      );
      expect(last.streak).toMatchObject({
        today: TODAY,
        current: daysBetween(BREAK, TODAY),
        todayFull: true,
      });

      // The upload was stamped once, at its first push.
      expect(await importAt(userId)).toEqual(NOW);

      // Re-sending the whole upload inside the hour changes nothing.
      now = at(20 * 60_000);
      const again: PushResult[] = [];
      for (const batch of batches) again.push(await importOk(phoneA, batch));
      expect(again.map((r) => r.applied)).toEqual(
        results.map((r) => r.applied),
      );
      expect(again.flatMap((r) => r.rejected)).toEqual(rejected);
      expect(again.map((r) => r.rev)).toEqual(
        again.map(() => results.at(-1)!.rev),
      );
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(
        rows.length,
      );
      expect(await importAt(userId)).toEqual(NOW);
    });

    it('grace days are applied in date order whatever order the batch lists them in', async () => {
      const { userId, phoneA } = await newUser();
      // Three grace days spent in March 2026; listed latest first, with other changes between.
      const res = await importOk(phoneA, [
        graceDay('2026-03-20'),
        dayTrack('2026-03-01', 'bible'),
        graceDay('2026-03-10'),
        graceDay('2026-03-02'),
      ]);
      expect(res.applied).toBe(3);
      expect(res.rejected).toEqual([
        expect.objectContaining({
          index: 0,
          id: '2026-03-20',
          reason: 'GRACE_DAY_LIMIT',
        }),
      ]);
      const graces = await prisma.graceDay.findMany({ where: { userId } });
      expect(graces.map((g) => localDateFromDb(g.localDate)).sort()).toEqual([
        '2026-03-02',
        '2026-03-10',
      ]);
    });
  });

  describe('once per user, open for an hour', () => {
    it('a second import push inside the hour works; one after it is refused whole', async () => {
      const { userId, phoneA } = await newUser();
      expect(await importAt(userId)).toBeNull();

      await importOk(phoneA, [dayTrack('2026-01-10', 'bible')]);
      expect(await importAt(userId)).toEqual(NOW);

      // 59 minutes later: still open, and the stamp doesn't move.
      now = at(59 * 60_000);
      const second = await importOk(phoneA, [dayTrack('2026-01-11', 'bible')]);
      expect(second).toMatchObject({ applied: 1, rejected: [] });
      expect(await importAt(userId)).toEqual(NOW);

      // The first import was more than an hour ago: the whole push is refused.
      now = NOW;
      await prisma.user.update({
        where: { id: userId },
        data: { localImportAt: new Date(NOW.getTime() - IMPORT_WINDOW_MS - 1) },
      });
      const before = await counts(userId);
      const revBefore = (await pullPage(phoneA)).rev;
      const late = [
        dayTrack(TODAY, 'bible'), // would be fine on its own
        dayTrack('2026-01-12', 'bible'),
        up('highlight', {
          book: 'JHN',
          chapter: 3,
          verse: 16,
          color: 'tint-green',
          at: NOW.toISOString(),
        }),
      ];
      const res = await push(phoneA, late, 'initial');
      expectError(res, 409, 'IMPORT_ALREADY_DONE');
      expect(errorOf(res).message).toMatch(/already uploaded/);
      expect(await counts(userId)).toEqual(before);
      expect((await pullPage(phoneA)).rev).toBe(revBefore);

      // Sent again as a normal push: today goes in, the old day hits the window.
      const normal = await pushOk(phoneA, late);
      expect(normal.applied).toBe(2);
      expect(normal.rejected).toEqual([
        expect.objectContaining({ index: 1, reason: 'DATE_TOO_OLD' }),
      ]);
    });

    it('exactly one hour after the first import push is still inside', async () => {
      const { userId, phoneA } = await newUser();
      // An empty import doesn't stamp (it can't use up the window); the first with changes does.
      await importOk(phoneA, []);
      expect(await importAt(userId)).toBeNull();
      await importOk(phoneA, [dayTrack('2026-01-31', 'bible')]);
      expect(await importAt(userId)).toEqual(NOW);
      now = at(HOUR);
      await importOk(phoneA, [dayTrack('2026-02-01', 'bible')]);
      now = at(HOUR + 1);
      expectError(
        await push(phoneA, [dayTrack('2026-02-02', 'bible')], 'initial'),
        409,
        'IMPORT_ALREADY_DONE',
      );
    });

    it('two phones importing at once: serialized, both inside the window, no duplicates', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const year = Array.from({ length: 300 }, (_, i) =>
        addDays('2025-12-01', i),
      );
      const changes = year.flatMap((d) => [
        dayTrack(d, 'bible'),
        dayTrack(d, 'prayer'),
      ]);
      // Overlapping halves (days 50–149 on both), B's in reverse order. Without the lock the
      // overlap would clash on the (user, day, track) key and come back as ID_TAKEN.
      const [a, b] = await Promise.all([
        importOk(phoneA, changes.slice(0, 300)),
        importOk(phoneB, changes.slice(100, 400).reverse()),
      ]);
      expect(a).toMatchObject({ applied: 300, rejected: [] });
      expect(b).toMatchObject({ applied: 300, rejected: [] });
      // Serialized: each wrote rows the other didn't, so the second saw a higher rev.
      expect(a.rev).not.toBe(b.rev);
      expect(await importAt(userId)).toEqual(NOW);
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(400);

      // Both phones finish their uploads within the hour.
      now = at(30 * 60_000);
      await Promise.all([
        importOk(phoneA, changes.slice(400)),
        importOk(phoneB, changes.slice(400)),
      ]);
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(
        changes.length,
      );
      expect(await importAt(userId)).toEqual(NOW);
    });
  });

  describe('the rules that still apply', () => {
    it('a normal push still enforces the 3-day window, even during the import hour', async () => {
      const { phoneA } = await newUser();
      await importOk(phoneA, [dayTrack('2026-06-01', 'bible')]);
      const res = await pushOk(phoneA, [
        dayTrack('2026-12-09', 'bible'),
        dayTrack('2026-12-10', 'bible'),
        graceDay('2026-11-01'),
      ]);
      expect(res.applied).toBe(1);
      expect(res.rejected.map((r) => [r.index, r.reason])).toEqual([
        [0, 'DATE_TOO_OLD'],
        [2, 'DATE_TOO_OLD'],
      ]);
    });

    it('future dates, and days before 2020, are refused during an import', async () => {
      const { userId, phoneA } = await newUser();
      const res = await importOk(phoneA, [
        dayTrack('2026-12-14', 'bible'), // today + 1: travel leeway
        dayTrack('2026-12-15', 'bible'),
        graceDay('2027-01-01'),
        // Finished "now" (a time in the future would be CLOCK_AHEAD first), dated next week.
        {
          ...prayed('2026-12-20'),
          data: { ...prayed('2026-12-20').data, finishedAt: NOW.toISOString() },
        },
        dayTrack('2019-12-31', 'bible'),
        dayTrack('2020-01-01', 'bible'),
        dayTrack('1970-01-01', 'sermons'),
      ]);
      expect(res.rejected.map((r) => [r.index, r.reason])).toEqual([
        [1, 'DATE_IN_FUTURE'],
        [2, 'DATE_IN_FUTURE'],
        [3, 'DATE_IN_FUTURE'],
        [4, 'DATE_TOO_OLD'],
        [6, 'DATE_TOO_OLD'],
      ]);
      expect(res.applied).toBe(2);
      expect(await prisma.prayerSession.count({ where: { userId } })).toBe(0);
    });

    it('a Prayer tick without a session: taken on import, refused on a normal push', async () => {
      const { userId, phoneA } = await newUser();
      const imported = await importOk(phoneA, [
        dayTrack('2025-08-01', 'prayer'),
        dayTrack(TODAY, 'prayer'),
      ]);
      expect(imported).toMatchObject({ applied: 2, rejected: [] });
      expect(await prisma.prayerSession.count({ where: { userId } })).toBe(0);

      const normal = await pushOk(phoneA, [dayTrack('2026-12-12', 'prayer')]);
      expect(normal.rejected).toEqual([
        expect.objectContaining({ reason: 'PRAYER_NEEDS_SESSION' }),
      ]);
      // The one the import took is just confirmed.
      expect(await pushOk(phoneA, [dayTrack(TODAY, 'prayer')])).toMatchObject({
        applied: 1,
        rejected: [],
      });
    });

    it('an unknown header value is a 400 and applies nothing', async () => {
      const { userId, phoneA } = await newUser();
      for (const value of ['yes', 'Initial', 'true', 'initial, initial']) {
        expectError(
          await push(phoneA, [dayTrack(TODAY, 'bible')], value),
          400,
          'VALIDATION_FAILED',
        );
      }
      expect(await importAt(userId)).toBeNull();
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(0);
    });

    it('a refused import push never stamps the user', async () => {
      // A 400 on the body happens before the lock: still no stamp.
      const { userId, phoneA } = await newUser();
      expectError(
        await push(phoneA, 'not a list', 'initial'),
        400,
        'VALIDATION_FAILED',
      );
      expect(await importAt(userId)).toBeNull();
    });
  });
});

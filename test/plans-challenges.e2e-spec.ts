import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { CLEANUP_LOCK_KEY, CleanupService } from '../src/jobs/cleanup.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { ChallengeTemplate } from '../src/types/challenge.types';
import type { ReadingPlan } from '../src/types/plan.types';
import type {
  PullChange,
  PullResult,
  PushResult,
} from '../src/types/sync.types';

/**
 * Blocks 4.0a, 4.1 and 4.1a against the real database and Redis:
 * - GET /v1/plans and GET /v1/challenges answer the seeded data in the app's shape (compared
 *   field for field with the app's JSON), with an ETag (304 on a match) and Cache-Control;
 * - a hidden plan is left out of /plans but still takes progress;
 * - the seed run twice changes nothing; an edited title is applied;
 * - leaving a plan (planProgress delete) syncs to the other phone, an older tick doesn't bring it
 *   back, a newer start does, a re-push changes nothing, and the cleanup purges it (resync).
 */

jest.setTimeout(60_000);

const DOMAIN = '@plans-e2e.test';
const HIDDEN_PLAN = 'e2e-hidden-plan';
const DAY = 24 * 3600 * 1000;

/** The app's own files, when the app repo sits next to this one (it does on a dev machine). */
const APP_DATA = join(__dirname, '../../lamb-app/src/data');
const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, 'utf8'));
const PLANS_FILE = readJson(
  join(__dirname, '../prisma/data/reading-plans.json'),
) as ReadingPlan[];
const CHALLENGES_FILE = readJson(
  join(__dirname, '../prisma/data/challenges.json'),
) as ChallengeTemplate[];

type Change = { type: string; op: string; data: Record<string, unknown> };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
/** An ISO time `minutes` from now (the real clock: plan progress has no date window). */
const T = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

describe('Plans, challenges and leaving a plan (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const pushOk = async (token: string, changes: Change[]) => {
    const res = await http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({ changes });
    expect(res.status).toBe(200);
    return dataOf<PushResult>(res);
  };
  const pullPage = async (token: string, since: string) =>
    dataOf<PullResult>(
      await http()
        .get('/v1/sync/pull')
        .query({ since })
        .set('Authorization', `Bearer ${token}`)
        .expect(200),
    );
  /** Pulls every page from `since`. */
  async function pullAll(token: string, since = '0') {
    const changes: PullChange[] = [];
    let cursor = since;
    for (;;) {
      const page = await pullPage(token, cursor);
      changes.push(...page.changes);
      cursor = page.rev;
      if (!page.hasMore) return { changes, rev: cursor };
    }
  }
  /** A phone's plans after applying pulled changes in order: planId → progress, gone when left. */
  const plansOnPhone = (
    changes: PullChange[],
    start: Map<string, Record<string, unknown>> = new Map(),
  ) => {
    const state = new Map(start);
    for (const c of changes) {
      if (c.type !== 'planProgress') continue;
      const id = c.data.planId as string;
      if (c.op === 'delete') state.delete(id);
      else state.set(id, c.data);
    }
    return state;
  };

  async function newUser() {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Plan Phone',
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
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await cleanUsers();
    await prisma.readingPlan.deleteMany({ where: { id: HIDDEN_PLAN } });
    await seedReadingPlans(prisma, PLANS_FILE);
    await seedChallenges(prisma, CHALLENGES_FILE);
  });

  afterAll(async () => {
    if (prisma) {
      await cleanUsers();
      await prisma.readingPlan.deleteMany({ where: { id: HIDDEN_PLAN } });
      // Put the data files' content back, whatever a failed test left.
      await seedReadingPlans(prisma, PLANS_FILE);
      await seedChallenges(prisma, CHALLENGES_FILE);
    }
    await redis?.client.del(CLEANUP_LOCK_KEY);
    await app?.close();
  });

  describe('the data files are the app’s', () => {
    const appFile = (name: string) => join(APP_DATA, name);
    const appRepo = existsSync(appFile('reading-plans.json'));

    (appRepo ? it : it.skip)(
      'prisma/data/reading-plans.json is the app’s src/data/reading-plans.json',
      () => {
        expect(PLANS_FILE).toEqual(readJson(appFile('reading-plans.json')));
      },
    );

    (appRepo ? it : it.skip)(
      'prisma/data/challenges.json is the `challenges` of the app’s src/data/circles.json',
      () => {
        const circles = readJson(appFile('circles.json')) as {
          challenges: unknown[];
        };
        expect(CHALLENGES_FILE).toEqual(circles.challenges);
        expect(CHALLENGES_FILE).toHaveLength(7);
      },
    );
  });

  describe('GET /v1/plans', () => {
    /** Only the seeded plans (another test file may have its own for a moment). */
    const seeded = (plans: ReadingPlan[]) => {
      const ids = new Set(PLANS_FILE.map((p) => p.id));
      return plans.filter((p) => ids.has(p.id));
    };

    it('is public and answers the seeded plans in the app’s shape and order, field for field', async () => {
      const res = await http().get('/v1/plans').expect(200);
      const plans = dataOf<ReadingPlan[]>(res);
      expect(seeded(plans)).toEqual(PLANS_FILE);
      // Same keys in the same order as the app's file (optional ones left out, not null).
      seeded(plans).forEach((plan, i) => {
        expect(Object.keys(plan).sort()).toEqual(
          Object.keys(PLANS_FILE[i]).sort(),
        );
        expect(JSON.stringify(plan.days)).toBe(
          JSON.stringify(PLANS_FILE[i].days),
        );
      });
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.headers.etag).toMatch(/^"[\w-]+"$/);
    });

    it('answers 304 with no body for a matching ETag (weak or in a list), 200 otherwise', async () => {
      const first = await http().get('/v1/plans').expect(200);
      const etag = first.headers.etag;
      const again = await http()
        .get('/v1/plans')
        .set('If-None-Match', etag)
        .expect(304);
      expect(again.text).toBe('');
      expect(again.headers.etag).toBe(etag);
      await http()
        .get('/v1/plans')
        .set('If-None-Match', `"other", W/${etag}`)
        .expect(304);
      await http().get('/v1/plans').set('If-None-Match', '"other"').expect(200);
    });

    it('leaves a hidden plan out, and the ETag changes; progress on it still syncs', async () => {
      const before = (await http().get('/v1/plans').expect(200)).headers.etag;
      await prisma.readingPlan.create({
        data: {
          id: HIDDEN_PLAN,
          title: 'Retired plan',
          icon: 'book',
          color: 'track-bible',
          tone: 'blue',
          summary: '',
          description: '',
          minutes: 5,
          days: [{ book: 'JHN', from: 1, title: 'In the beginning' }],
          sortOrder: 99,
          hidden: false,
        },
      });
      const shown = await http().get('/v1/plans').expect(200);
      expect(dataOf<ReadingPlan[]>(shown).map((p) => p.id)).toContain(
        HIDDEN_PLAN,
      );
      expect(shown.headers.etag).not.toBe(before);

      // Someone starts it, then staff hide it.
      const { phoneA, phoneB } = await newUser();
      const started = T(-30);
      await pushOk(phoneA, [
        {
          type: 'planProgress',
          op: 'upsert',
          data: {
            planId: HIDDEN_PLAN,
            startedAt: started,
            done: [1],
            active: true,
            updatedAt: started,
          },
        },
      ]);
      await prisma.readingPlan.update({
        where: { id: HIDDEN_PLAN },
        data: { hidden: true },
      });

      const hidden = await http().get('/v1/plans').expect(200);
      expect(dataOf<ReadingPlan[]>(hidden).map((p) => p.id)).not.toContain(
        HIDDEN_PLAN,
      );
      expect(hidden.headers.etag).toBe(before);

      // Their progress on it still syncs: phone B ticks day 2, phone A pulls it.
      const result = await pushOk(phoneB, [
        {
          type: 'planProgress',
          op: 'upsert',
          data: {
            planId: HIDDEN_PLAN,
            startedAt: started,
            done: [1, 2],
            active: true,
            updatedAt: T(-1),
          },
        },
      ]);
      expect(result.rejected).toEqual([]);
      const onA = plansOnPhone((await pullAll(phoneA)).changes);
      expect(onA.get(HIDDEN_PLAN)).toMatchObject({ done: [1, 2] });
    });

    it('GET /v1/plans/mine: the plans the caller is on, hidden ones included, never someone else’s or a left one', async () => {
      const mine = (token?: string, etag?: string) => {
        const req = http().get('/v1/plans/mine');
        if (token) req.set('Authorization', `Bearer ${token}`);
        if (etag) req.set('If-None-Match', etag);
        return req;
      };
      expect((await mine()).status).toBe(401);

      const [visible] = dataOf<ReadingPlan[]>(
        await http().get('/v1/plans').expect(200),
      );
      await prisma.readingPlan.upsert({
        where: { id: HIDDEN_PLAN },
        create: {
          id: HIDDEN_PLAN,
          title: 'Retired plan',
          icon: 'book',
          color: 'track-bible',
          tone: 'blue',
          summary: '',
          description: '',
          minutes: 5,
          days: [{ book: 'JHN', from: 1, title: 'In the beginning' }],
          sortOrder: 99,
          hidden: true,
        },
        update: { hidden: true },
      });
      const start = (planId: string, at: string) => ({
        type: 'planProgress' as const,
        op: 'upsert' as const,
        data: { planId, startedAt: at, done: [], active: true, updatedAt: at },
      });
      const me = await newUser();
      const other = await newUser();
      await pushOk(me.phoneA, [
        start(visible.id, T(-30)),
        start(HIDDEN_PLAN, T(-30)),
      ]);
      await pushOk(other.phoneA, [start(HIDDEN_PLAN, T(-30))]);

      const res = await mine(me.phoneB).expect(200);
      expect(res.headers['cache-control']).toBe('private, no-cache');
      const plans = dataOf<ReadingPlan[]>(res);
      expect(plans.map((p) => p.id)).toEqual([visible.id, HIDDEN_PLAN]);
      // The same shape as /plans.
      expect(plans[0]).toEqual(visible);
      expect(plans[1]).toMatchObject({
        id: HIDDEN_PLAN,
        title: 'Retired plan',
      });
      expect((await mine(me.phoneB, res.headers.etag)).status).toBe(304);

      // Leaving the hidden plan takes it out of the list.
      await pushOk(me.phoneA, [
        {
          type: 'planProgress',
          op: 'delete',
          data: { planId: HIDDEN_PLAN, updatedAt: T(-1) },
        },
      ]);
      const after = dataOf<ReadingPlan[]>(await mine(me.phoneB).expect(200));
      expect(after.map((p) => p.id)).toEqual([visible.id]);

      // Nobody on a plan: an empty list.
      const fresh = await newUser();
      expect(
        dataOf<ReadingPlan[]>(await mine(fresh.phoneA).expect(200)),
      ).toEqual([]);
    });
  });

  describe('GET /v1/challenges', () => {
    const seeded = (list: ChallengeTemplate[]) => {
      const ids = new Set(CHALLENGES_FILE.map((c) => c.id));
      return list.filter((c) => ids.has(c.id));
    };

    it('is public and answers the 7 seeded challenges in the app’s shape and order, field for field', async () => {
      const res = await http().get('/v1/challenges').expect(200);
      const list = seeded(dataOf<ChallengeTemplate[]>(res));
      expect(list).toEqual(CHALLENGES_FILE);
      expect(list).toHaveLength(7);
      list.forEach((c, i) =>
        expect(Object.keys(c).sort()).toEqual(
          Object.keys(CHALLENGES_FILE[i]).sort(),
        ),
      );
      expect(res.headers['cache-control']).toBe('public, max-age=300');
    });

    it('answers 304 for a matching ETag', async () => {
      const etag = (await http().get('/v1/challenges').expect(200)).headers
        .etag;
      const res = await http()
        .get('/v1/challenges')
        .set('If-None-Match', etag)
        .expect(304);
      expect(res.text).toBe('');
    });

    it('stores the track each challenge is counted from (fasting and thanks: Prayer)', async () => {
      const rows = await prisma.challenge.findMany({
        where: { id: { in: CHALLENGES_FILE.map((c) => c.id) } },
        select: { id: true, track: true },
      });
      expect(Object.fromEntries(rows.map((r) => [r.id, r.track]))).toEqual({
        'prayer-21': 'PRAYER',
        'gospels-30': 'BIBLE',
        'psalms-7': 'BIBLE',
        'fasting-7': 'PRAYER',
        'bible-year': 'BIBLE',
        'thanks-40': 'PRAYER',
        'proverbs-31': 'BIBLE',
      });
    });
  });

  describe('the seed', () => {
    it('run twice changes nothing (no write, same updatedAt, same ETag)', async () => {
      await seedReadingPlans(prisma, PLANS_FILE);
      await seedChallenges(prisma, CHALLENGES_FILE);
      const stamps = async () => ({
        plans: await prisma.readingPlan.findMany({
          select: { id: true, updatedAt: true },
          orderBy: { id: 'asc' },
        }),
        challenges: await prisma.challenge.findMany({
          select: { id: true, updatedAt: true },
          orderBy: { id: 'asc' },
        }),
      });
      const before = await stamps();
      const etags = async () => [
        (await http().get('/v1/plans').expect(200)).headers.etag,
        (await http().get('/v1/challenges').expect(200)).headers.etag,
      ];
      const etagsBefore = await etags();

      expect(await seedReadingPlans(prisma, PLANS_FILE)).toEqual({
        created: 0,
        updated: 0,
        unchanged: PLANS_FILE.length,
        kept: 0,
      });
      expect(await seedChallenges(prisma, CHALLENGES_FILE)).toEqual({
        created: 0,
        updated: 0,
        unchanged: 7,
        kept: 0,
      });
      expect(await stamps()).toEqual(before);
      expect(await etags()).toEqual(etagsBefore);
    });

    it('applies an edited title (and a removed optional field), and never deletes', async () => {
      const edited = PLANS_FILE.map((p) =>
        p.id === 'proverbs-31'
          ? { ...p, title: 'Proverbs, one a day', readers: undefined }
          : p,
      ).filter((p) => p.id !== 'psalms-comfort-14');
      // proverbs-31's title, and the plan after the dropped one moves up (sortOrder).
      expect(await seedReadingPlans(prisma, edited)).toMatchObject({
        updated: 2,
        created: 0,
      });
      const plans = dataOf<ReadingPlan[]>(
        await http().get('/v1/plans').expect(200),
      );
      const proverbs = plans.find((p) => p.id === 'proverbs-31');
      expect(proverbs?.title).toBe('Proverbs, one a day');
      expect(proverbs).not.toHaveProperty('readers');
      // Left out of the file: still there.
      expect(plans.map((p) => p.id)).toContain('psalms-comfort-14');

      const challenges = CHALLENGES_FILE.map((c) =>
        c.id === 'fasting-7' ? { ...c, title: 'Fast and pray' } : c,
      );
      expect(await seedChallenges(prisma, challenges)).toMatchObject({
        updated: 1,
      });
      const listed = dataOf<ChallengeTemplate[]>(
        await http().get('/v1/challenges').expect(200),
      );
      expect(listed.find((c) => c.id === 'fasting-7')?.title).toBe(
        'Fast and pray',
      );

      // Back to the files.
      await seedReadingPlans(prisma, PLANS_FILE);
      await seedChallenges(prisma, CHALLENGES_FILE);
      const restored = dataOf<ReadingPlan[]>(
        await http().get('/v1/plans').expect(200),
      );
      expect(restored.find((p) => p.id === 'proverbs-31')).toEqual(
        PLANS_FILE.find((p) => p.id === 'proverbs-31'),
      );
    });
  });

  describe('leaving a plan syncs (planProgress delete, block 4.0a)', () => {
    const PLAN = 'gospels-30';
    const progress = (
      updatedAt: string,
      done: number[],
      startedAt = T(-600),
    ): Change => ({
      type: 'planProgress',
      op: 'upsert',
      data: { planId: PLAN, startedAt, done, active: true, updatedAt },
    });
    const leave = (updatedAt: string, planId = PLAN): Change => ({
      type: 'planProgress',
      op: 'delete',
      data: { planId, updatedAt },
    });

    it('leave on phone A → gone on phone B; an older tick from B doesn’t bring it back; a later start does', async () => {
      const { phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [progress(T(-60), [1, 2])]);
      const first = await pullAll(phoneB);
      let onB = plansOnPhone(first.changes);
      expect(onB.get(PLAN)).toMatchObject({ done: [1, 2] });

      // A leaves the plan.
      const leftAt = T(-10);
      expect((await pushOk(phoneA, [leave(leftAt)])).rejected).toEqual([]);
      const afterLeave = await pullAll(phoneB, first.rev);
      expect(afterLeave.changes).toEqual([
        {
          type: 'planProgress',
          op: 'delete',
          rev: expect.any(String) as string,
          data: { planId: PLAN, updatedAt: leftAt },
        },
      ]);
      onB = plansOnPhone(afterLeave.changes, onB);
      expect(onB.has(PLAN)).toBe(false);

      // B was offline and ticked day 3 before A left: applied, changes nothing.
      const stale = await pushOk(phoneB, [progress(T(-20), [1, 2, 3])]);
      expect(stale.rejected).toEqual([]);
      const afterStale = await pullAll(phoneB, afterLeave.rev);
      expect(afterStale.changes).toEqual([]);
      expect(plansOnPhone((await pullAll(phoneA)).changes).has(PLAN)).toBe(
        false,
      );

      // A starts it again later: back on both phones, fresh.
      const again = T(-1);
      await pushOk(phoneA, [progress(again, [], again)]);
      onB = plansOnPhone((await pullAll(phoneB, afterLeave.rev)).changes, onB);
      expect(onB.get(PLAN)).toEqual({
        planId: PLAN,
        startedAt: again,
        done: [],
        active: true,
        updatedAt: again,
      });
    });

    it('a re-pushed leave changes nothing; a leave for a plan never synced leaves a tombstone; an unknown plan is refused', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [progress(T(-60), [1])]);
      const leftAt = T(-5);
      const first = await pushOk(phoneA, [leave(leftAt)]);
      const second = await pushOk(phoneA, [leave(leftAt)]);
      expect(second).toEqual(first);

      // B never had proverbs-31 on the server: the delete still leaves a tombstone.
      const result = await pushOk(phoneB, [
        leave(T(-3), 'proverbs-31'),
        leave(T(-3), 'no-such-plan'),
      ]);
      expect(result.rejected).toEqual([
        expect.objectContaining({
          index: 1,
          type: 'planProgress',
          id: 'no-such-plan',
          reason: 'UNKNOWN_PLAN',
        }),
      ]);
      const rows = await prisma.planProgress.findMany({
        where: { userId },
        orderBy: { planId: 'asc' },
      });
      expect(
        rows.map((r) => [r.planId, !!r.deletedAt, !!r.tombstonedAt]),
      ).toEqual([
        [PLAN, true, true],
        ['proverbs-31', true, true],
      ]);
      expect(rows[0].daysDone).toEqual([]);
    });

    it('the cleanup purges an old plan tombstone; a phone that missed it is told to resync', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [progress(T(-60), [1])]);
      const cursorB = (await pullAll(phoneB)).rev;
      await pushOk(phoneA, [leave(T(-30))]);
      // Stored 91 days ago by the server's clock.
      await prisma.planProgress.updateMany({
        where: { userId },
        data: { tombstonedAt: new Date(Date.now() - 91 * DAY) },
      });
      const tombstone = await prisma.planProgress.findFirstOrThrow({
        where: { userId },
      });

      await redis.client.del(CLEANUP_LOCK_KEY);
      await new CleanupService(prisma, redis).run();
      expect(await prisma.planProgress.count({ where: { userId } })).toBe(0);
      const purge = await prisma.syncPurge.findUniqueOrThrow({
        where: { userId },
      });
      expect(purge.purgedRev).toBeGreaterThanOrEqual(tombstone.rev);

      expect(await pullPage(phoneB, cursorB)).toEqual({
        changes: [],
        rev: '0',
        hasMore: true,
        resync: true,
      });
    });
  });
});

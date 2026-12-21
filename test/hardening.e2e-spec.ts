import {
  Body,
  Controller,
  HttpStatus,
  Logger,
  Module,
  Post,
  type INestApplication,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ERROR } from '../src/common/constants/messages.config';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { AppException } from '../src/common/errors/app.exception';
import { Idempotent } from '../src/common/idempotency/idempotent.decorator';
import {
  IDEMPOTENCY_USER_MAX_RECORDS,
  idempotencyCountKey,
  idempotencyRedisKey,
} from '../src/common/idempotency/idempotency.rules';
import { hashPassword } from '../src/common/utils/password';
import { localDateToDb, localToday } from '../src/common/utils/dates';
import { env } from '../src/config/env.validation';
import {
  CircleRole,
  ReportTarget,
  VerseStatus,
} from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SignInLockoutService } from '../src/modules/auth/sign-in-lockout.service';
import { SYNC_ROW_LIMITS } from '../src/modules/sync/appliers/applier';
import {
  invalidateSermonListCache,
  SermonsService,
} from '../src/modules/sermons/sermons.service';
import {
  invalidateApprovedVerseCache,
  WordOfTheDayService,
} from '../src/modules/word-of-the-day/word-of-the-day.service';
import { PrismaService, SYNC_LOCK_WAIT_MS } from '../src/prisma/prisma.service';
import { userSyncLockKey } from '../src/prisma/user-sync-lock';
import { RedisService } from '../src/redis/redis.service';
import type { Circle, Testimony } from '../src/types/circle.types';
import type { PushResult } from '../src/types/sync.types';

// block 6.4 hardening fixes (see docs/build-plan.md 6.4)

jest.setTimeout(180_000);

const DOMAIN = '@hardening-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const VERSE_ID = 'ZEP.3.17';
const EXTRA_VERSE_ID = 'PSA.23.1-hardening';

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;

@Controller('test-hardening')
class HardeningTestController {
  @Post('echo')
  @Idempotent()
  echo(@Body() body: { size?: number }): { text: string } {
    return { text: 'z'.repeat(body?.size ?? 10) };
  }

  @Post('fail')
  @Idempotent()
  fail(): never {
    throw new AppException(HttpStatus.CONFLICT, ERROR.CONFLICT);
  }
}

@Module({ controllers: [HardeningTestController] })
class HardeningTestModule {}

type TestUser = { userId: string; access: string; email: string };

describe('Block 6.4 hardening (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;
  let ipCounter = 0;

  const http = () => request(app.getHttpServer());
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });
  // a fresh IPv4 per call, so per-IP limits from other tests never interfere
  const freshIp = () =>
    `198.18.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

  async function newUser(name = 'Hard'): Promise<TestUser> {
    const email = `u-${++counter}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email,
        name,
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    const session = await app.get(AuthService).startSession(user, {});
    return { userId: user.id, access: session.accessToken, email };
  }

  async function newCircle(owner: TestUser): Promise<Circle> {
    const res = await http()
      .post('/v1/circles')
      .set(auth(owner))
      .set('Idempotency-Key', randomUUID())
      .send({
        name: `Hard ${RUN}`.slice(0, 40),
        type: 'group',
        challenge: null,
      });
    expect(res.status).toBe(201);
    return dataOf<Circle>(res);
  }

  const push = (u: TestUser, changes: object[]) =>
    http().post('/v1/sync/push').set(auth(u)).send({ changes });

  const cleanUp = async () => {
    await prisma.circle.deleteMany({
      where: { members: { some: { user: { email: { endsWith: DOMAIN } } } } },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await prisma.verse.deleteMany({
      where: { id: { in: [VERSE_ID, EXTRA_VERSE_ID] } },
    });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, HardeningTestModule],
    }).compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await redis.client.flushdb();
    await cleanUp();
  });

  afterAll(async () => {
    if (prisma) await cleanUp();
    await redis?.client.flushdb();
    await app?.close();
  });

  afterEach(() => jest.restoreAllMocks());

  describe('idempotency store (H3)', () => {
    const echo = (u: TestUser, size: number, key = randomUUID()) =>
      http()
        .post('/v1/test-hardening/echo')
        .set(auth(u))
        .set('Idempotency-Key', key)
        .send({ size });

    it('keeps a small body sealed and replays it', async () => {
      const u = await newUser();
      const key = randomUUID();
      const first = await echo(u, 100, key);
      expect(first.status).toBe(201);
      const again = await echo(u, 100, key);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.headers['idempotent-body']).toBeUndefined();
      expect(again.body).toEqual(first.body);
    });

    it('a body over 8 KB keeps only status and hash; the replay is the status with data null', async () => {
      const u = await newUser();
      const key = randomUUID();
      const first = await echo(u, 20_000, key);
      expect(first.status).toBe(201);
      expect(dataOf<{ text: string }>(first).text).toHaveLength(20_000);
      const stored = await redis.client.get(
        idempotencyRedisKey(u.userId, 'POST', '/v1/test-hardening/echo', key),
      );
      expect(stored).toContain('"omitted":true');
      expect(stored!.length).toBeLessThan(400);

      const again = await echo(u, 20_000, key);
      expect(again.status).toBe(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.headers['idempotent-body']).toBe('omitted');
      expect(again.body).toEqual({ data: null });
      // a different body with the same key is still refused
      expect(codeOf(await echo(u, 5, key))).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('over the per-user cap: 429 with Retry-After; replays and other users still work', async () => {
      const u = await newUser();
      const other = await newUser();
      const kept = randomUUID();
      await echo(u, 10, kept).expect(201);
      await redis.client.set(
        idempotencyCountKey(u.userId),
        String(IDEMPOTENCY_USER_MAX_RECORDS),
        'EX',
        3600,
      );
      const refused = await echo(u, 10);
      expect(refused.status).toBe(429);
      expect(codeOf(refused)).toBe('RATE_LIMITED');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(3500);
      // a replay of a kept key needs no new record
      const replay = await echo(u, 10, kept);
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      await echo(other, 10).expect(201);
    });

    it('counts new records per user and gives a slot back when the request fails', async () => {
      const u = await newUser();
      await echo(u, 10).expect(201);
      await echo(u, 10).expect(201);
      expect(await redis.client.get(idempotencyCountKey(u.userId))).toBe('2');
      const ttl = await redis.client.ttl(idempotencyCountKey(u.userId));
      expect(ttl).toBeGreaterThan(86_000);
      // a request that fails after its claim gives the slot back
      const res = await http()
        .post('/v1/test-hardening/fail')
        .set(auth(u))
        .set('Idempotency-Key', randomUUID())
        .send({});
      expect(res.status).toBe(409);
      expect(await redis.client.get(idempotencyCountKey(u.userId))).toBe('2');
    });

    it('Amen and "I prayed for this" are limited to 60 an hour per user', async () => {
      const owner = await newUser();
      const circle = await newCircle(owner);
      const t = await http()
        .post(`/v1/circles/${circle.id}/testimonies`)
        .set(auth(owner))
        .set('Idempotency-Key', randomUUID())
        .send({ answered: 'Answered', text: 'Thank you' });
      expect(t.status).toBe(201);
      const testimony = dataOf<Testimony>(t);
      const amen = () =>
        http()
          .post(`/v1/circles/${circle.id}/testimonies/${testimony.id}/amen`)
          .set(auth(owner))
          .set('Idempotency-Key', randomUUID());
      for (let i = 0; i < 60; i++) expect((await amen()).status).toBe(200);
      const over = await amen();
      expect(over.status).toBe(429);
      expect(codeOf(over)).toBe('RATE_LIMITED');
    });
  });

  describe('IPv6 /64 and the per-email budget (M1)', () => {
    const signIn = (email: string, password: string, ip: string) =>
      http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', ip)
        .send({ email, password });

    it('one /64 is one address for the sign-in lockout', async () => {
      const u = await newUser();
      const prefix = `2001:db8:${(++ipCounter).toString(16)}:1`;
      for (let i = 1; i <= 5; i++) {
        const res = await signIn(
          u.email,
          'wrong password 1',
          `${prefix}::${i}`,
        );
        expect(res.status).toBe(401);
      }
      const locked = await signIn(u.email, PASSWORD, `${prefix}::ffff`);
      expect(locked.status).toBe(429);
      expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
      // another /64 is not locked
      const other = `2001:db8:${(++ipCounter).toString(16)}:2::1`;
      expect((await signIn(u.email, PASSWORD, other)).status).toBe(200);
    });

    it('20 failures for one email from any IPs lock it for an hour, the same for unknown emails', async () => {
      const u = await newUser();
      const ghost = `ghost-${RUN}${DOMAIN}`;
      for (const email of [u.email, ghost]) {
        for (let i = 0; i < 20; i++) {
          const res = await signIn(email, 'wrong password 1', freshIp());
          expect(res.status).toBe(401);
        }
        const locked = await signIn(email, 'wrong password 1', freshIp());
        expect(locked.status).toBe(429);
        expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
        expect((locked.body as ErrorBody).error.message).toMatch(
          /60 minutes|59 minutes/,
        );
      }
      // the right password from a new IP is refused too, until a reset clears it
      expect((await signIn(u.email, PASSWORD, freshIp())).status).toBe(429);
      await app.get(SignInLockoutService).clearForEmail(u.email);
      expect((await signIn(u.email, PASSWORD, freshIp())).status).toBe(200);
    });

    it('a success forgets the email’s failures', async () => {
      const u = await newUser();
      for (let i = 0; i < 19; i++) {
        await signIn(u.email, 'wrong password 1', freshIp()).expect(401);
      }
      await signIn(u.email, PASSWORD, freshIp()).expect(200);
      for (let i = 0; i < 19; i++) {
        await signIn(u.email, 'wrong password 1', freshIp()).expect(401);
      }
      expect((await signIn(u.email, PASSWORD, freshIp())).status).toBe(200);
    });

    it('the global limiter counts an IPv6 /64 once (health: 60 a minute per IP)', async () => {
      const prefix = `2001:db8:${(++ipCounter).toString(16)}:9`;
      for (let i = 1; i <= 60; i++) {
        const res = await http()
          .get('/v1/health')
          .set('X-Forwarded-For', `${prefix}::${i.toString(16)}`);
        expect(res.status).toBe(200);
      }
      const over = await http()
        .get('/v1/health')
        .set('X-Forwarded-For', `${prefix}:abcd::1`);
      expect(over.status).toBe(429);
      const elsewhere = await http()
        .get('/v1/health')
        .set('X-Forwarded-For', `2001:db8:${(++ipCounter).toString(16)}:9::1`);
      expect(elsewhere.status).toBe(200);
    });
  });

  describe('invite codes (M2)', () => {
    it('new codes are LAMBA-XXXX-XXXX and work however they are typed', async () => {
      const owner = await newUser();
      const joiner = await newUser();
      const circle = await newCircle(owner);
      expect(circle.inviteCode).toMatch(
        /^LAMBA-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/,
      );
      const typed = circle.inviteCode!.replace(/-/g, '').toLowerCase();
      const look = await http()
        .get(`/v1/invites/${typed}`)
        .set(auth(joiner))
        .set('X-Forwarded-For', freshIp());
      expect(look.status).toBe(200);
      expect(dataOf<{ code: string }>(look).code).toBe(circle.inviteCode);
    });

    it('an old 4-character code keeps working until it is renewed', async () => {
      const owner = await newUser();
      const joiner = await newUser();
      const circle = await newCircle(owner);
      const old = `LAMBA-${RUN.slice(-4)
        .toUpperCase()
        .replace(/[01OIL]/g, 'Z')}`;
      await prisma.circleInvite.deleteMany({ where: { code: old } });
      await prisma.circleInvite.updateMany({
        where: { circleId: circle.id },
        data: { revokedAt: new Date() },
      });
      await prisma.circleInvite.create({
        data: {
          code: old,
          circleId: circle.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      const look = await http()
        .get(`/v1/invites/${old.slice(6).toLowerCase()}`)
        .set(auth(joiner))
        .set('X-Forwarded-For', freshIp());
      expect(look.status).toBe(200);
      const join = await http()
        .post(`/v1/invites/${old}/accept`)
        .set(auth(joiner))
        .set('X-Forwarded-For', freshIp())
        .set('Idempotency-Key', randomUUID())
        .send({ role: 'doer' });
      expect(join.status).toBe(201);
      // renewing gives an 8-character code and the old one stops working
      const renewed = await http()
        .post(`/v1/circles/${circle.id}/invite`)
        .set(auth(owner));
      expect(renewed.status).toBeLessThan(300);
      expect(dataOf<Circle>(renewed).inviteCode).toMatch(/^LAMBA-\w{4}-\w{4}$/);
      const gone = await http()
        .get(`/v1/invites/${old}`)
        .set(auth(joiner))
        .set('X-Forwarded-For', freshIp());
      expect(codeOf(gone)).toBe('INVITE_INVALID');
      await prisma.circleInvite.deleteMany({ where: { code: old } });
    });
  });

  describe('sync storage caps (M4)', () => {
    const point = (id: string, text = 'Wisdom') => ({
      type: 'prayerPoint',
      op: 'upsert',
      data: { id, text, updatedAt: new Date().toISOString() },
    });

    it('past the prayer point cap a new point is refused per change; edits still apply', async () => {
      const u = await newUser();
      const now = new Date();
      const filler = Array.from(
        { length: SYNC_ROW_LIMITS.prayerPoint - 1 },
        (_, i) => ({
          id: `fill-${i}`,
          userId: u.userId,
          textEnc: Uint8Array.from([1, 2, 3]),
          createdAt: now,
          updatedAt: now,
        }),
      );
      await prisma.prayerPoint.createMany({ data: filler });
      const res = await push(u, [
        point('new-1'),
        point('new-2'),
        point('new-1', 'Wisdom, edited'),
      ]);
      expect(res.status).toBe(200);
      const result = dataOf<PushResult>(res);
      expect(result.applied).toBe(2);
      expect(result.rejected).toEqual([
        expect.objectContaining({
          index: 1,
          type: 'prayerPoint',
          id: 'new-2',
          reason: 'SYNC_LIMIT_REACHED',
        }),
      ]);
      expect(
        await prisma.prayerPoint.count({ where: { userId: u.userId } }),
      ).toBe(SYNC_ROW_LIMITS.prayerPoint);
      // deleting a point the server has frees nothing (tombstones count) but applies
      const del = await push(u, [
        {
          type: 'prayerPoint',
          op: 'delete',
          data: { id: 'new-1', updatedAt: new Date().toISOString() },
        },
      ]);
      expect(dataOf<PushResult>(del).rejected).toEqual([]);
    });

    it('past the prayer session cap a new session is refused', async () => {
      const u = await newUser();
      const day = localDateToDb(localToday('Africa/Lagos'));
      const now = new Date();
      const filler = Array.from(
        { length: SYNC_ROW_LIMITS.prayerSession },
        (_, i) => ({
          id: `s-${i}`,
          userId: u.userId,
          localDate: day,
          minutes: 5,
          pointCount: 0,
          startedAt: now,
        }),
      );
      await prisma.prayerSession.createMany({ data: filler });
      const res = await push(u, [
        {
          type: 'prayerSession',
          op: 'upsert',
          data: {
            id: 'one-more',
            date: localToday('Africa/Lagos'),
            minutes: 10,
            points: 0,
            finishedAt: new Date().toISOString(),
          },
        },
      ]);
      expect(res.status).toBe(200);
      expect(dataOf<PushResult>(res).rejected[0]?.reason).toBe(
        'SYNC_LIMIT_REACHED',
      );
    });
  });

  describe('sync lock wait (load-test fix 4)', () => {
    it('a push that waits longer than the limit for the user’s lock is 503 SERVER_BUSY', async () => {
      const u = await newUser();
      const holder = new Client({ connectionString: env.DATABASE_URL });
      await holder.connect();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          userSyncLockKey(u.userId),
        ]);
        const started = Date.now();
        const res = await push(u, [
          {
            type: 'dayTrack',
            op: 'upsert',
            data: { localDate: localToday('Africa/Lagos'), track: 'bible' },
          },
        ]);
        const waited = Date.now() - started;
        expect(res.status).toBe(503);
        expect(codeOf(res)).toBe('SERVER_BUSY');
        expect(res.headers['retry-after']).toBe('3');
        expect(waited).toBeGreaterThanOrEqual(SYNC_LOCK_WAIT_MS - 100);
        expect(waited).toBeLessThan(SYNC_LOCK_WAIT_MS + 3_000);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
      // free again: the same push applies
      const ok = await push(u, [
        {
          type: 'dayTrack',
          op: 'upsert',
          data: { localDate: localToday('Africa/Lagos'), track: 'bible' },
        },
      ]);
      expect(ok.status).toBe(200);
      expect(dataOf<PushResult>(ok).applied).toBe(1);
    });

    it('three devices of one user pushing at once all succeed, in order', async () => {
      const u = await newUser();
      const today = localToday('Africa/Lagos');
      for (let round = 0; round < 5; round++) {
        const batches = [0, 1, 2].map((d) =>
          Array.from({ length: 15 }, (_, i) => ({
            type: 'highlight',
            op: 'upsert',
            data: {
              book: 'PSA',
              chapter: 1 + d,
              verse: 1 + i,
              color: 'tint-green',
              at: new Date(Date.now() - 1000 + round).toISOString(),
            },
          })),
        );
        const results = await Promise.all(batches.map((b) => push(u, b)));
        for (const res of results) {
          expect(res.status).toBe(200);
          expect(dataOf<PushResult>(res).rejected).toEqual([]);
        }
      }
      const tick = await push(u, [
        {
          type: 'dayTrack',
          op: 'upsert',
          data: { localDate: today, track: 'bible' },
        },
      ]);
      expect(tick.status).toBe(200);
    });
  });

  describe('public routes (M5)', () => {
    it('/v1/sermons is served from a 60 s cache, cleared by invalidation', async () => {
      invalidateSermonListCache();
      const service = app.get(SermonsService);
      const list = jest.spyOn(service, 'list');
      const etag = jest.spyOn(service, 'etag');
      const first = await http()
        .get('/v1/sermons')
        .set('X-Forwarded-For', freshIp());
      expect(first.status).toBe(200);
      for (let i = 0; i < 5; i++) {
        const res = await http()
          .get('/v1/sermons')
          .set('X-Forwarded-For', freshIp());
        expect(res.body).toEqual(first.body);
        expect(res.headers.etag).toBe(first.headers.etag);
      }
      const notModified = await http()
        .get('/v1/sermons')
        .set('If-None-Match', first.headers.etag)
        .set('X-Forwarded-For', freshIp());
      expect(notModified.status).toBe(304);
      expect(list).toHaveBeenCalledTimes(1);
      expect(etag).toHaveBeenCalledTimes(1);
      invalidateSermonListCache();
      await http().get('/v1/sermons').set('X-Forwarded-For', freshIp());
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('/v1/sermons is limited to 600 a minute per IP', async () => {
      const ip = freshIp();
      const server = app.getHttpServer();
      for (let i = 0; i < 600; i++) {
        const res = await request(server)
          .get('/v1/sermons')
          .set('X-Forwarded-For', ip);
        expect(res.status).toBe(200);
      }
      const over = await request(server)
        .get('/v1/sermons')
        .set('X-Forwarded-For', ip);
      expect(over.status).toBe(429);
      expect(codeOf(over)).toBe('RATE_LIMITED');
    });

    it('/v1/health runs one real check per 5 s, shared by callers', async () => {
      const raw = jest.spyOn(prisma, '$queryRaw');
      await new Promise((r) => setTimeout(r, 5_100));
      for (let i = 0; i < 10; i++) {
        const res = await http()
          .get('/v1/health')
          .set('X-Forwarded-For', freshIp());
        expect(res.status).toBe(200);
        expect(dataOf<{ db: string }>(res).db).toBe('ok');
      }
      expect(raw).toHaveBeenCalledTimes(1);
    });
  });

  describe('reported testimonies can’t be rewritten (L8)', () => {
    it('hidden or reported → 409 TESTIMONY_LOCKED; text unchanged; after dismissal it can change', async () => {
      const author = await newUser();
      const reporter = await newUser();
      const circle = await newCircle(author);
      await prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: reporter.userId,
          role: CircleRole.DOER,
        },
      });
      const share = (text: string) =>
        http()
          .post(`/v1/circles/${circle.id}/testimonies`)
          .set(auth(author))
          .set('Idempotency-Key', randomUUID())
          .send({ answered: 'Job', text, pointId: 'p-1' });
      const first = await share('Original words');
      expect(first.status).toBe(201);
      const id = dataOf<Testimony>(first).id;
      expect((await share('Edited once')).status).toBe(200);

      const report = await prisma.report.create({
        data: {
          reporterId: reporter.userId,
          targetType: ReportTarget.TESTIMONY,
          targetId: id,
          reason: 'abuse',
        },
      });
      const refused = await share('Rewritten after the report');
      expect(refused.status).toBe(409);
      expect(codeOf(refused)).toBe('TESTIMONY_LOCKED');
      const list = await http()
        .get(`/v1/circles/${circle.id}/testimonies`)
        .set(auth(reporter));
      expect(JSON.stringify(list.body)).toContain('Edited once');
      expect(JSON.stringify(list.body)).not.toContain('Rewritten');

      await prisma.report.update({
        where: { id: report.id },
        data: { status: 'DISMISSED' },
      });
      await prisma.testimony.update({
        where: { id },
        data: { hiddenAt: new Date() },
      });
      expect(codeOf(await share('While hidden'))).toBe('TESTIMONY_LOCKED');

      await prisma.testimony.update({
        where: { id },
        data: { hiddenAt: null },
      });
      expect((await share('After review')).status).toBe(200);
    });
  });

  describe('word of the day verse cache (load-test fix 6)', () => {
    it('loads the approved verses once per minute per process, and again after invalidation', async () => {
      await prisma.verse.upsert({
        where: { id: VERSE_ID },
        create: {
          id: VERSE_ID,
          book: 'ZEP',
          chapter: 3,
          verse: 17,
          text: 'The LORD thy God in the midst of thee is mighty.',
          thought: 'He rejoices over you.',
          themes: ['joy'],
          seasons: [],
          status: VerseStatus.APPROVED,
        },
        update: { status: VerseStatus.APPROVED },
      });
      invalidateApprovedVerseCache();
      const words = app.get(WordOfTheDayService);
      const load = jest.spyOn(words, 'approvedVerses');
      for (let i = 0; i < 3; i++) {
        const u = await newUser();
        const res = await http().get('/v1/me/word-of-the-day').set(auth(u));
        expect(res.status).toBe(200);
      }
      expect(load).toHaveBeenCalledTimes(1);
      invalidateApprovedVerseCache();
      const u = await newUser();
      await http().get('/v1/me/word-of-the-day').set(auth(u)).expect(200);
      expect(load).toHaveBeenCalledTimes(2);
      load.mockRestore();
    });

    it('a verse approved or retired straight in the database is seen on the next call', async () => {
      invalidateApprovedVerseCache();
      const words = app.get(WordOfTheDayService);
      const load = jest.spyOn(words, 'approvedVerses');
      try {
        await http()
          .get('/v1/me/word-of-the-day')
          .set(auth(await newUser()))
          .expect(200);
        expect(load).toHaveBeenCalledTimes(1);
        const extra = EXTRA_VERSE_ID;
        await prisma.verse.create({
          data: {
            id: extra,
            book: 'PSA',
            chapter: 23,
            verse: 1,
            text: 'The LORD is my shepherd; I shall not want.',
            thought: 'You are looked after.',
            themes: ['peace'],
            seasons: [],
            status: VerseStatus.APPROVED,
          },
        });
        await http()
          .get('/v1/me/word-of-the-day')
          .set(auth(await newUser()))
          .expect(200);
        expect(load).toHaveBeenCalledTimes(2);
        await prisma.verse.update({
          where: { id: extra },
          data: { status: VerseStatus.RETIRED },
        });
        await http()
          .get('/v1/me/word-of-the-day')
          .set(auth(await newUser()))
          .expect(200);
        expect(load).toHaveBeenCalledTimes(3);
      } finally {
        load.mockRestore();
      }
    });
  });

  describe('Swagger (M3)', () => {
    it('is served outside production and never in production', async () => {
      expect((await http().get('/docs')).status).toBe(200);
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const prodApp = moduleRef.createNestApplication<NestExpressApplication>();
      configureApp(prodApp, { production: true });
      await prodApp.init();
      try {
        const server = prodApp.getHttpServer() as App;
        expect((await request(server).get('/docs')).status).toBe(404);
        expect((await request(server).get('/docs-json')).status).toBe(404);
      } finally {
        await prodApp.close();
      }
    });
  });
});

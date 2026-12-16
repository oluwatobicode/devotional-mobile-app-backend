import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Options as PinoHttpOptions } from 'pino-http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { loggerConfig } from '../src/config/logger.config';
import {
  ActorType,
  CircleBadge,
  CircleRole,
  ReportStatus,
  StaffRole,
} from '../src/generated/prisma/enums';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { REPORT_NOTE_CONTEXT } from '../src/modules/reports/report-rules';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type {
  Circle,
  CircleRequest,
  Testimony,
  TestimonyPage,
} from '../src/types/circle.types';
import type {
  ModerationResult,
  ReportDetail,
  ReportGroup,
  ReportReceipt,
} from '../src/types/report.types';

/**
 * Block 5.5: reporting from the app (who can report what, one open report per person and
 * item, races, idempotency, the rate limit), the automatic hide at three reporters, and the
 * staff side (list, detail, act, dismiss, roles, audit). Every log line is captured, so the
 * last test can check that no note or reported text reached a log.
 */

jest.setTimeout(180_000);

const logLines: string[] = [];
const capture = new Writable({
  write(chunk: Buffer, _encoding, done) {
    logLines.push(chunk.toString('utf8'));
    done();
  },
});
loggerConfig.pinoHttp = [
  {
    ...(loggerConfig.pinoHttp as PinoHttpOptions),
    level: 'trace',
    transport: undefined,
  },
  capture,
];

const DOMAIN = '@reports-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);

/** Every distinctive text this file writes; none may appear in a log or an audit row. */
const SECRETS: string[] = [];
const secret = (what: string) => {
  const text = `${what} rq${RUN}x${SECRETS.length}`;
  SECRETS.push(text);
  return text;
};

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
const expectError = (res: request.Response, status: number, code: string) =>
  expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
    status,
    code,
  });

type TestUser = { userId: string; access: string; name: string };
type Group = {
  owner: TestUser;
  admin: TestUser;
  bisi: TestUser;
  tobi: TestUser;
  ada: TestUser;
  outsider: TestUser;
  circle: Circle;
};

describe('Reports and moderation (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const auth = (u: { access: string }) => ({
    Authorization: `Bearer ${u.access}`,
  });

  async function newUser(
    name: string,
    staffRole: StaffRole | null = null,
  ): Promise<TestUser> {
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email: `u-${++counter}-${RUN}${DOMAIN}`,
          name,
          passwordHash: await hashPassword(PASSWORD),
        }),
        staffRole,
      },
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { userId: user.id, access: session.accessToken, name };
  }

  /** A staff member with a live 12-hour staff session (sign-in itself is 5.2's test). */
  async function newStaff(role: StaffRole): Promise<TestUser> {
    const user = await newUser(`Staff ${role}`, role);
    const { sessionId } = await app
      .get(SessionService)
      .create(user.userId, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    const { accessToken } = await app
      .get(AccessTokenService)
      .sign({ userId: user.userId, sessionId }, new Date(), 'admin');
    return { ...user, access: accessToken };
  }

  /** A family circle: owner, an admin, three plain members, and someone outside it. */
  async function familyCircle(): Promise<Group> {
    const [owner, admin, bisi, tobi, ada, outsider] = await Promise.all([
      newUser('Tunde'),
      newUser('Mummy'),
      newUser('Bisi'),
      newUser('Tobi'),
      newUser('Ada'),
      newUser('Stranger'),
    ]);
    const res = await http()
      .post('/v1/circles')
      .set(auth(owner))
      .set('Idempotency-Key', randomUUID())
      .send({
        name: `Adeyemi ${RUN}`.slice(0, 40),
        type: 'family',
        challenge: null,
      });
    expect(res.status).toBe(201);
    const circle = dataOf<Circle>(res);
    const add = (u: TestUser, badge: CircleBadge | null = null) =>
      prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: u.userId,
          badge,
          role: CircleRole.DOER,
        },
      });
    await add(admin, CircleBadge.ADMIN);
    await add(bisi);
    await add(tobi);
    await add(ada);
    return { owner, admin, bisi, tobi, ada, outsider, circle };
  }

  const report = (u: TestUser, body: object, key: string = randomUUID()) =>
    http()
      .post('/v1/reports')
      .set(auth(u))
      .set('Idempotency-Key', key)
      .send(body);

  async function shareTestimony(
    u: TestUser,
    circleId: string,
  ): Promise<Testimony> {
    const res = await http()
      .post(`/v1/circles/${circleId}/testimonies`)
      .set(auth(u))
      .set('Idempotency-Key', randomUUID())
      .send({
        answered: secret('Healing for Grandma'),
        text: secret('Grandma came home'),
      });
    expect(res.status).toBe(201);
    return dataOf<Testimony>(res);
  }
  async function ask(u: TestUser, circleId: string): Promise<CircleRequest> {
    const res = await http()
      .post(`/v1/circles/${circleId}/requests`)
      .set(auth(u))
      .set('Idempotency-Key', randomUUID())
      .send({ text: secret('Please pray for my exams') });
    expect(res.status).toBe(201);
    return dataOf<CircleRequest>(res);
  }
  const getCircle = (u: TestUser, id: string) =>
    http().get(`/v1/circles/${id}`).set(auth(u));
  const adminGet = (u: TestUser, path: string) =>
    http().get(`/v1/admin${path}`).set(auth(u));
  const adminPost = (u: TestUser, path: string, body: object = {}) =>
    http().post(`/v1/admin${path}`).set(auth(u)).send(body);

  /** Three members report it: hidden (testimonies, requests) or flagged. */
  async function reportedByThree(
    g: Group,
    targetType: string,
    targetId: string,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const u of [g.bisi, g.tobi, g.ada]) {
      const res = await report(u, {
        targetType,
        targetId,
        reason: 'abuse',
        note: secret(`note from ${u.name}`),
      });
      expect(res.status).toBe(201);
      ids.push(dataOf<ReportReceipt>(res).id);
    }
    return ids;
  }

  let moderator: TestUser;
  let superAdmin: TestUser;

  const cleanUsers = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.report.deleteMany({ where: { reporterId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.circle.deleteMany({
      where: { members: { some: { userId: { in: ids } } } },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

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
    moderator = await newStaff(StaffRole.MODERATOR);
    superAdmin = await newStaff(StaffRole.SUPER_ADMIN);
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  // ─── Reporting from the app ──

  describe('POST /v1/reports', () => {
    it('only what the reporter can see; anything else is not found', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const r = await ask(g.bisi, g.circle.id);

      expectError(
        await report(g.outsider, { targetType: 'testimony', targetId: t.id }),
        404,
        'TESTIMONY_NOT_FOUND',
      );
      expectError(
        await report(g.outsider, { targetType: 'request', targetId: r.id }),
        404,
        'REQUEST_NOT_FOUND',
      );
      expectError(
        await report(g.outsider, {
          targetType: 'circle',
          targetId: g.circle.id,
        }),
        404,
        'CIRCLE_NOT_FOUND',
      );
      expectError(
        await report(g.outsider, {
          targetType: 'user',
          targetId: g.bisi.userId,
        }),
        404,
        'MEMBER_NOT_FOUND',
      );
      // Unknown and malformed ids answer the same.
      expectError(
        await report(g.tobi, {
          targetType: 'testimony',
          targetId: randomUUID(),
        }),
        404,
        'TESTIMONY_NOT_FOUND',
      );
      expectError(
        await report(g.tobi, { targetType: 'request', targetId: 'not-an-id' }),
        404,
        'REQUEST_NOT_FOUND',
      );
      // A member who left can't report what's in the circle any more.
      await prisma.circleMember.updateMany({
        where: { circleId: g.circle.id, userId: g.ada.userId },
        data: { leftAt: new Date() },
      });
      expectError(
        await report(g.ada, { targetType: 'testimony', targetId: t.id }),
        404,
        'TESTIMONY_NOT_FOUND',
      );
      expectError(
        await report(g.tobi, { targetType: 'user', targetId: g.ada.userId }),
        404,
        'MEMBER_NOT_FOUND',
      );
      // Members can.
      const ok = await report(g.tobi, {
        targetType: 'testimony',
        targetId: t.id.toUpperCase(),
        reason: 'spam',
      });
      expect(ok.status).toBe(201);
      expect(dataOf<ReportReceipt>(ok)).toEqual({
        id: expect.any(String) as string,
        targetType: 'testimony',
        targetId: t.id,
        reason: 'spam',
        status: 'open',
        createdAt: expect.any(String) as string,
      });
      expect(
        (await report(g.tobi, { targetType: 'user', targetId: g.bisi.userId }))
          .status,
      ).toBe(201);
      expect(
        (await report(g.tobi, { targetType: 'circle', targetId: g.circle.id }))
          .status,
      ).toBe(201);
      expect(
        await prisma.report.count({ where: { reporterId: g.outsider.userId } }),
      ).toBe(0);
    });

    it('not yourself or your own: CANNOT_REPORT_OWN', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const r = await ask(g.bisi, g.circle.id);
      for (const body of [
        { targetType: 'testimony', targetId: t.id },
        { targetType: 'request', targetId: r.id },
        { targetType: 'user', targetId: g.bisi.userId },
        { targetType: 'user', targetId: g.bisi.userId.toUpperCase() },
      ]) {
        expectError(await report(g.bisi, body), 400, 'CANNOT_REPORT_OWN');
      }
      // The owner closes their own circle instead.
      expectError(
        await report(g.owner, { targetType: 'circle', targetId: g.circle.id }),
        400,
        'CANNOT_REPORT_OWN',
      );
      expect(
        await prisma.report.count({ where: { reporterId: g.bisi.userId } }),
      ).toBe(0);
    });

    it('validates the body; the message never repeats the note', async () => {
      const g = await familyCircle();
      const note = secret('x'.repeat(501));
      for (const body of [
        { targetType: 'post', targetId: g.circle.id },
        { targetType: 'circle' },
        { targetType: 'circle', targetId: g.circle.id, reason: 'boring' },
        { targetType: 'circle', targetId: g.circle.id, note },
      ]) {
        const res = await report(g.tobi, body);
        expectError(res, 400, 'VALIDATION_FAILED');
        expect(JSON.stringify(res.body)).not.toContain(note.slice(0, 50));
      }
      // Needs an Idempotency-Key.
      const res = await http()
        .post('/v1/reports')
        .set(auth(g.tobi))
        .send({ targetType: 'circle', targetId: g.circle.id });
      expectError(res, 400, 'IDEMPOTENCY_KEY_INVALID');
    });

    it('the note is stored encrypted with the reporter’s key; reason defaults to other', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const note = secret('She is posting adverts');
      const res = await report(g.tobi, {
        targetType: 'testimony',
        targetId: t.id,
        note: `  ${note}  `,
      });
      expect(res.status).toBe(201);
      const row = await prisma.report.findUniqueOrThrow({
        where: { id: dataOf<ReportReceipt>(res).id },
      });
      expect(row.reason).toBe('other');
      expect(row.note).not.toContain(note);
      expect(
        await app
          .get(CryptoService)
          .decryptFor(
            g.tobi.userId,
            Buffer.from(row.note!, 'base64'),
            REPORT_NOTE_CONTEXT,
          ),
      ).toBe(note);
      // An empty note is no note.
      const res2 = await report(g.tobi, {
        targetType: 'user',
        targetId: g.bisi.userId,
        note: '   ',
      });
      const row2 = await prisma.report.findUniqueOrThrow({
        where: { id: dataOf<ReportReceipt>(res2).id },
      });
      expect(row2.note).toBeNull();
    });

    it('one open report per reporter and item: again → 200 with the same report; replays too', async () => {
      const g = await familyCircle();
      const r = await ask(g.bisi, g.circle.id);
      const key = randomUUID();
      const first = await report(
        g.tobi,
        { targetType: 'request', targetId: r.id },
        key,
      );
      expect(first.status).toBe(201);
      const replay = await report(
        g.tobi,
        { targetType: 'request', targetId: r.id },
        key,
      );
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      const again = await report(g.tobi, {
        targetType: 'request',
        targetId: r.id,
        reason: 'spam',
      });
      expect(again.status).toBe(200);
      expect(dataOf<ReportReceipt>(again)).toEqual(
        dataOf<ReportReceipt>(first),
      );
      expect(
        await prisma.report.count({
          where: { reporterId: g.tobi.userId, targetId: r.id },
        }),
      ).toBe(1);

      // Once staff handle it, a new report is a new row.
      await prisma.report.updateMany({
        where: { targetId: r.id },
        data: { status: ReportStatus.DISMISSED },
      });
      const fresh = await report(g.tobi, {
        targetType: 'request',
        targetId: r.id,
      });
      expect(fresh.status).toBe(201);
      expect(dataOf<ReportReceipt>(fresh).id).not.toBe(
        dataOf<ReportReceipt>(first).id,
      );
    });

    it('parallel reports by one person → exactly one row', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          report(g.tobi, { targetType: 'testimony', targetId: t.id }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 200, 200, 200, 201]);
      expect(
        new Set(results.map((r) => dataOf<ReportReceipt>(r).id)).size,
      ).toBe(1);
      expect(await prisma.report.count({ where: { targetId: t.id } })).toBe(1);
    });

    it('three reporters at once hide it exactly once', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const results = await Promise.all(
        [g.tobi, g.ada, g.admin, g.owner].map((u) =>
          report(u, { targetType: 'testimony', targetId: t.id }),
        ),
      );
      // The fourth may be refused: the item was hidden by then (hidden reads as gone).
      const created = results.filter((r) => r.status === 201).length;
      expect(created).toBeGreaterThanOrEqual(3);
      for (const r of results.filter((r) => r.status !== 201)) {
        expectError(r, 404, 'TESTIMONY_NOT_FOUND');
      }
      const row = await prisma.testimony.findUniqueOrThrow({
        where: { id: t.id },
      });
      expect(row.hiddenAt).not.toBeNull();
      expect(
        await prisma.auditLog.count({
          where: { action: 'report.auto-hide', targetId: t.id },
        }),
      ).toBe(1);
    });

    it('20 an hour per user (repeats count)', async () => {
      const g = await familyCircle();
      const body = { targetType: 'circle', targetId: g.circle.id };
      for (let i = 0; i < 20; i++) {
        expect([200, 201]).toContain((await report(g.ada, body)).status);
      }
      const res = await report(g.ada, body);
      expectError(res, 429, 'RATE_LIMITED');
      expect(res.headers['retry-after']).toBeDefined();
    });
  });

  // ─── Hiding at three reporters ──

  describe('auto-hide', () => {
    it('a testimony reported by three people leaves the wall, the count and the circle; Amen 404', async () => {
      const g = await familyCircle();
      const keep = await shareTestimony(g.owner, g.circle.id);
      const t = await shareTestimony(g.admin, g.circle.id);

      // Two reports, or one person twice, don't hide it.
      await report(g.bisi, { targetType: 'testimony', targetId: t.id });
      await report(g.bisi, { targetType: 'testimony', targetId: t.id });
      await report(g.tobi, { targetType: 'testimony', targetId: t.id });
      let circle = dataOf<Circle>(await getCircle(g.owner, g.circle.id));
      expect(circle.testimonyCount).toBe(2);

      const third = await report(g.ada, {
        targetType: 'testimony',
        targetId: t.id,
      });
      expect(third.status).toBe(201);
      expect(
        (await prisma.testimony.findUniqueOrThrow({ where: { id: t.id } }))
          .hiddenAt,
      ).not.toBeNull();

      circle = dataOf<Circle>(await getCircle(g.owner, g.circle.id));
      expect(circle.testimonyCount).toBe(1);
      expect(circle.testimonies.map((x) => x.id)).toEqual([keep.id]);
      const wall = dataOf<TestimonyPage>(
        await http()
          .get(`/v1/circles/${g.circle.id}/testimonies`)
          .set(auth(g.admin)),
      );
      expect(wall.items.map((x) => x.id)).toEqual([keep.id]);
      expectError(
        await http()
          .post(`/v1/circles/${g.circle.id}/testimonies/${t.id}/amen`)
          .set(auth(g.owner))
          .set('Idempotency-Key', randomUUID()),
        404,
        'TESTIMONY_NOT_FOUND',
      );
      // A hidden item can't be reported (it reads as gone).
      expectError(
        await report(g.owner, { targetType: 'testimony', targetId: t.id }),
        404,
        'TESTIMONY_NOT_FOUND',
      );

      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'report.auto-hide', targetId: t.id },
      });
      expect(audit).toMatchObject({
        actorType: ActorType.SYSTEM,
        actorId: null,
        targetType: 'testimony',
        meta: { openReporters: 3 },
      });
    });

    it('a request reported by three: gone from the list and circle; pray and answer 404', async () => {
      const g = await familyCircle();
      const r = await ask(g.owner, g.circle.id);
      await reportedByThree(g, 'request', r.id);
      const circle = dataOf<Circle>(await getCircle(g.owner, g.circle.id));
      expect(circle.requests).toEqual([]);
      const list = await http()
        .get(`/v1/circles/${g.circle.id}/requests`)
        .set(auth(g.bisi));
      expect(dataOf<{ items: unknown[] }>(list).items).toEqual([]);
      expectError(
        await http()
          .post(`/v1/circles/${g.circle.id}/requests/${r.id}/prayers`)
          .set(auth(g.bisi))
          .set('Idempotency-Key', randomUUID()),
        404,
        'REQUEST_NOT_FOUND',
      );
      expectError(
        await http()
          .post(`/v1/circles/${g.circle.id}/requests/${r.id}/answer`)
          .set(auth(g.owner)),
        404,
        'REQUEST_NOT_FOUND',
      );
    });

    it('a circle or person reported by three is only flagged: nothing closed or suspended', async () => {
      const g = await familyCircle();
      await reportedByThree(g, 'circle', g.circle.id);
      await reportedByThree(g, 'user', g.admin.userId);
      expect((await getCircle(g.owner, g.circle.id)).status).toBe(200);
      const admin = await prisma.user.findUniqueOrThrow({
        where: { id: g.admin.userId },
      });
      expect(admin.suspendedAt).toBeNull();

      const list = dataOf<{ items: ReportGroup[] }>(
        await adminGet(moderator, '/reports?targetType=circle&limit=100'),
      );
      const group = list.items.find((i) => i.targetId === g.circle.id)!;
      expect(group).toMatchObject({
        targetType: 'circle',
        reports: 3,
        reporters: 3,
        flagged: true,
        target: { exists: true, circle: { id: g.circle.id, closed: false } },
      });
    });
  });

  // ─── Staff ──

  describe('admin', () => {
    it('moderators and super admins only', async () => {
      const g = await familyCircle();
      const ids = await reportedByThree(g, 'user', g.admin.userId);
      const support = await newStaff(StaffRole.SUPPORT);
      const editor = await newStaff(StaffRole.CONTENT_EDITOR);
      for (const u of [support, editor]) {
        expectError(await adminGet(u, '/reports'), 403, 'STAFF_ROLE_REQUIRED');
        expectError(
          await adminGet(u, `/reports/${ids[0]}`),
          403,
          'STAFF_ROLE_REQUIRED',
        );
        expectError(
          await adminPost(u, `/reports/${ids[0]}/dismiss`),
          403,
          'STAFF_ROLE_REQUIRED',
        );
        expectError(
          await adminPost(u, `/reports/${ids[0]}/action`, {
            action: 'suspend_user',
          }),
          403,
          'STAFF_ROLE_REQUIRED',
        );
      }
      // An app token never works on admin routes.
      expectError(await adminGet(g.owner, '/reports'), 401, 'UNAUTHORIZED');
      expect((await adminGet(moderator, '/reports')).status).toBe(200);
      expect((await adminGet(superAdmin, '/reports')).status).toBe(200);
      // Nothing was handled by the refused calls.
      expect(
        await prisma.report.count({
          where: { id: { in: ids }, status: ReportStatus.OPEN },
        }),
      ).toBe(3);
    });

    it('lists reports grouped per item with counts, filters and pages, without any text', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.owner, g.circle.id);
      const r = await ask(g.owner, g.circle.id);
      await report(g.bisi, {
        targetType: 'testimony',
        targetId: t.id,
        reason: 'spam',
      });
      await report(g.tobi, {
        targetType: 'testimony',
        targetId: t.id,
        reason: 'spam',
      });
      await report(g.tobi, {
        targetType: 'request',
        targetId: r.id,
        note: secret('n'),
      });

      const res = await adminGet(moderator, '/reports?status=open&limit=100');
      expect(res.status).toBe(200);
      const page = dataOf<{ items: ReportGroup[]; nextCursor: string | null }>(
        res,
      );
      const tg = page.items.find((i) => i.targetId === t.id)!;
      expect(tg).toEqual({
        reportId: expect.any(String) as string,
        targetType: 'testimony',
        targetId: t.id,
        status: 'open',
        reports: 2,
        reporters: 2,
        reasons: { spam: 2, abuse: 0, inappropriate: 0, other: 0 },
        firstReportedAt: expect.any(String) as string,
        lastReportedAt: expect.any(String) as string,
        flagged: false,
        target: {
          exists: true,
          hidden: false,
          circle: { id: g.circle.id, name: g.circle.name, closed: false },
          user: { id: g.owner.userId, name: 'Tunde', suspended: false },
        },
      });
      const newest = await prisma.report.findFirstOrThrow({
        where: { targetId: t.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(tg.reportId).toBe(newest.id);
      for (const s of SECRETS)
        expect(JSON.stringify(res.body)).not.toContain(s);

      // Filter by type.
      const onlyRequests = dataOf<{ items: ReportGroup[] }>(
        await adminGet(moderator, '/reports?targetType=request&limit=100'),
      );
      expect(onlyRequests.items.every((i) => i.targetType === 'request')).toBe(
        true,
      );
      expect(onlyRequests.items.some((i) => i.targetId === r.id)).toBe(true);

      // Pages of one walk every group once, newest activity first.
      const all = page.items.map((i) => `${i.targetType}:${i.targetId}`);
      const walked: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const p = dataOf<{ items: ReportGroup[]; nextCursor: string | null }>(
          await adminGet(moderator, `/reports?limit=1${q}`),
        );
        walked.push(...p.items.map((i) => `${i.targetType}:${i.targetId}`));
        cursor = p.nextCursor;
      } while (cursor && walked.length <= all.length);
      expect(walked).toEqual(all);
      const times = page.items.map((i) => i.lastReportedAt);
      expect([...times].sort().reverse()).toEqual(times);

      expectError(
        await adminGet(moderator, '/reports?status=closed'),
        400,
        'VALIDATION_FAILED',
      );
      expectError(
        await adminGet(moderator, '/reports?cursor=abc'),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('detail shows the words, every report with the reporter and note; audited as a view', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.owner, g.circle.id);
      const notes = await Promise.all(
        [g.bisi, g.tobi].map(async (u) => {
          const note = secret(`reported by ${u.name}`);
          await report(u, {
            targetType: 'testimony',
            targetId: t.id,
            note,
            reason: 'abuse',
          });
          return note;
        }),
      );
      const reportId = (
        await prisma.report.findFirstOrThrow({
          where: { targetId: t.id, reporterId: g.bisi.userId },
        })
      ).id;

      const res = await adminGet(moderator, `/reports/${reportId}`);
      expect(res.status).toBe(200);
      const detail = dataOf<ReportDetail>(res);
      const stored = await prisma.testimony.findUniqueOrThrow({
        where: { id: t.id },
      });
      expect(detail.report.id).toBe(reportId);
      expect(detail.target).toMatchObject({
        type: 'testimony',
        id: t.id,
        exists: true,
        hiddenAt: null,
        circle: {
          id: g.circle.id,
          name: g.circle.name,
          closedAt: null,
          members: 5,
          owner: { id: g.owner.userId, name: 'Tunde' },
        },
        user: { id: g.owner.userId, name: 'Tunde', suspendedAt: null },
        content: {
          answered: t.answered,
          text: t.text,
          createdAt: stored.createdAt.toISOString(),
        },
      });
      expect(detail.reports).toHaveLength(2);
      expect(detail.openReporters).toBe(2);
      const bisiReport = detail.reports.find(
        (x) => x.reporter.id === g.bisi.userId,
      )!;
      expect(bisiReport).toMatchObject({
        status: 'open',
        reason: 'abuse',
        note: notes[0],
        reporter: {
          id: g.bisi.userId,
          name: 'Bisi',
          email: expect.stringContaining(DOMAIN) as string,
        },
        handledAt: null,
        handledBy: null,
        action: null,
      });

      const view = await prisma.auditLog.findFirstOrThrow({
        where: {
          action: 'report.view',
          actorId: moderator.userId,
          targetId: reportId,
        },
      });
      expect(view).toMatchObject({
        actorType: ActorType.STAFF,
        targetType: 'report',
        meta: expect.objectContaining({
          targetType: 'testimony',
          targetId: t.id,
          contentShown: true,
        }) as object,
      });

      expectError(
        await adminGet(moderator, `/reports/${randomUUID()}`),
        404,
        'REPORT_NOT_FOUND',
      );
      expectError(
        await adminGet(moderator, '/reports/nope'),
        404,
        'REPORT_NOT_FOUND',
      );
    });

    it('dismiss: every open report dismissed, the auto-hidden testimony comes back; again → 409', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.owner, g.circle.id);
      const ids = await reportedByThree(g, 'testimony', t.id);
      expect(
        dataOf<Circle>(await getCircle(g.owner, g.circle.id)).testimonyCount,
      ).toBe(0);

      const res = await adminPost(moderator, `/reports/${ids[1]}/dismiss`);
      expect(res.status).toBe(200);
      expect(dataOf<ModerationResult>(res)).toEqual({
        action: 'dismiss',
        targetType: 'testimony',
        targetId: t.id,
        resolved: 3,
        hidden: false,
      });
      const rows = await prisma.report.findMany({ where: { id: { in: ids } } });
      expect(rows.every((r) => r.status === ReportStatus.DISMISSED)).toBe(true);
      expect(
        rows.every((r) => r.handledById === moderator.userId && r.handledAt),
      ).toBe(true);
      const circle = dataOf<Circle>(await getCircle(g.owner, g.circle.id));
      expect(circle.testimonyCount).toBe(1);
      expect(circle.testimonies.map((x) => x.id)).toEqual([t.id]);

      expect(
        await prisma.auditLog.findFirstOrThrow({
          where: {
            action: 'report.dismiss',
            actorId: moderator.userId,
            targetId: ids[1],
          },
        }),
      ).toMatchObject({
        targetType: 'report',
        meta: expect.objectContaining({
          itemId: t.id,
          resolved: 3,
          restored: true,
        }) as object,
      });
      expectError(
        await adminPost(moderator, `/reports/${ids[0]}/dismiss`),
        409,
        'REPORT_ALREADY_RESOLVED',
      );
      // It can be reported again, as a new report.
      expect(
        (await report(g.bisi, { targetType: 'testimony', targetId: t.id }))
          .status,
      ).toBe(201);
    });

    it('hide and unhide a request; each resolves the open reports; audited in the transaction', async () => {
      const g = await familyCircle();
      const r = await ask(g.owner, g.circle.id);
      const first = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'request', targetId: r.id }),
      );
      await report(g.tobi, { targetType: 'request', targetId: r.id });

      const hide = await adminPost(moderator, `/reports/${first.id}/action`, {
        action: 'hide',
      });
      expect(hide.status).toBe(200);
      expect(dataOf<ModerationResult>(hide)).toEqual({
        action: 'hide',
        targetType: 'request',
        targetId: r.id,
        resolved: 2,
        hidden: true,
        circleId: g.circle.id,
      });
      expect(
        dataOf<Circle>(await getCircle(g.bisi, g.circle.id)).requests,
      ).toEqual([]);
      const handled = await prisma.report.findMany({
        where: { targetId: r.id },
      });
      expect(handled.map((x) => [x.status, x.action, x.handledById])).toEqual([
        [ReportStatus.ACTIONED, 'hide', moderator.userId],
        [ReportStatus.ACTIONED, 'hide', moderator.userId],
      ]);

      const unhide = await adminPost(moderator, `/reports/${first.id}/action`, {
        action: 'unhide',
      });
      expect(dataOf<ModerationResult>(unhide)).toMatchObject({
        resolved: 0,
        hidden: false,
      });
      expect(
        dataOf<Circle>(await getCircle(g.bisi, g.circle.id)).requests.map(
          (x) => x.id,
        ),
      ).toEqual([r.id]);

      const rows = await prisma.auditLog.findMany({
        where: {
          actorId: moderator.userId,
          targetId: first.id,
          action: { in: ['report.hide', 'report.unhide'] },
        },
        orderBy: { createdAt: 'asc' },
      });
      expect(
        rows.map((x) => [x.action, (x.meta as { resolved: number }).resolved]),
      ).toEqual([
        ['report.hide', 2],
        ['report.unhide', 0],
      ]);
      // Exactly one row per action (the interceptor didn't write a second).
      expect(
        await prisma.auditLog.count({
          where: { actorId: moderator.userId, targetId: first.id },
        }),
      ).toBe(2);
    });

    it('actions that don’t fit the report are refused and change nothing', async () => {
      const g = await familyCircle();
      const circleReport = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'circle', targetId: g.circle.id }),
      );
      const userReport = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'user', targetId: g.tobi.userId }),
      );
      const cases: [string, object, number, string][] = [
        [circleReport.id, { action: 'hide' }, 400, 'REPORT_ACTION_INVALID'],
        [userReport.id, { action: 'unhide' }, 400, 'REPORT_ACTION_INVALID'],
        [
          circleReport.id,
          { action: 'remove_member' },
          400,
          'REPORT_ACTION_INVALID',
        ],
        [
          userReport.id,
          { action: 'close_circle', reason: 'Abuse' },
          400,
          'REPORT_ACTION_INVALID',
        ],
        [circleReport.id, { action: 'close_circle' }, 400, 'VALIDATION_FAILED'],
        [
          circleReport.id,
          { action: 'suspend_user', userId: g.owner.userId, reason: ' ' },
          400,
          'VALIDATION_FAILED',
        ],
        [
          userReport.id,
          { action: 'remove_member', circleId: randomUUID() },
          404,
          'MEMBER_NOT_FOUND',
        ],
        [
          circleReport.id,
          { action: 'suspend_user', userId: g.outsider.userId, reason: 'x' },
          404,
          'MEMBER_NOT_FOUND',
        ],
        [circleReport.id, { action: 'ban' }, 400, 'VALIDATION_FAILED'],
      ];
      for (const [id, body, status, code] of cases) {
        expectError(
          await adminPost(moderator, `/reports/${id}/action`, body),
          status,
          code,
        );
      }
      expect(
        await prisma.report.count({
          where: {
            id: { in: [circleReport.id, userReport.id] },
            status: ReportStatus.OPEN,
          },
        }),
      ).toBe(2);
      expect(
        await prisma.auditLog.count({
          where: {
            actorId: moderator.userId,
            targetId: { in: [circleReport.id, userReport.id] },
          },
        }),
      ).toBe(0);
    });

    it('remove_member from a testimony report: the author leaves, the code is renewed, every open report resolved', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.tobi, g.circle.id);
      const ids = await Promise.all(
        [g.bisi, g.ada].map(
          async (u) =>
            dataOf<ReportReceipt>(
              await report(u, { targetType: 'testimony', targetId: t.id }),
            ).id,
        ),
      );
      const oldCode = dataOf<Circle>(
        await getCircle(g.owner, g.circle.id),
      ).inviteCode!;

      const res = await adminPost(moderator, `/reports/${ids[0]}/action`, {
        action: 'remove_member',
        userId: g.owner.userId, // ignored: a testimony's report is about its author
      });
      expect(res.status).toBe(200);
      expect(dataOf<ModerationResult>(res)).toMatchObject({
        action: 'remove_member',
        resolved: 2,
        circleId: g.circle.id,
        userId: g.tobi.userId,
      });
      expectError(
        await getCircle(g.tobi, g.circle.id),
        404,
        'CIRCLE_NOT_FOUND',
      );
      const after = dataOf<Circle>(await getCircle(g.owner, g.circle.id));
      expect(after.members.map((m) => m.id)).not.toContain(g.tobi.userId);
      expect(after.inviteCode).not.toBe(oldCode);
      expectError(
        await http().get(`/v1/invites/${oldCode}`).set(auth(g.outsider)),
        404,
        'INVITE_INVALID',
      );
      expect(
        await prisma.inboxItem.count({
          where: { userId: g.tobi.userId, title: { contains: 'no longer in' } },
        }),
      ).toBe(1);
      expect(
        (await prisma.report.findMany({ where: { id: { in: ids } } })).every(
          (r) =>
            r.status === ReportStatus.ACTIONED && r.action === 'remove_member',
        ),
      ).toBe(true);
      expect(
        await prisma.auditLog.findFirstOrThrow({
          where: { action: 'report.remove-member', targetId: ids[0] },
        }),
      ).toMatchObject({
        actorId: moderator.userId,
        meta: expect.objectContaining({
          circleId: g.circle.id,
          userId: g.tobi.userId,
          resolved: 2,
        }) as object,
      });
      // Again: they're not in the circle any more.
      expectError(
        await adminPost(moderator, `/reports/${ids[1]}/action`, {
          action: 'remove_member',
        }),
        404,
        'MEMBER_NOT_FOUND',
      );
    });

    it('close_circle from a circle report: 404 to every member, the code dead', async () => {
      const g = await familyCircle();
      const ids = await reportedByThree(g, 'circle', g.circle.id);
      const code = dataOf<Circle>(
        await getCircle(g.owner, g.circle.id),
      ).inviteCode!;
      const reason = 'Spam ring, three reports';
      const res = await adminPost(moderator, `/reports/${ids[2]}/action`, {
        action: 'close_circle',
        reason,
      });
      expect(dataOf<ModerationResult>(res)).toMatchObject({
        action: 'close_circle',
        resolved: 3,
        circleId: g.circle.id,
      });
      for (const u of [g.owner, g.bisi]) {
        expectError(await getCircle(u, g.circle.id), 404, 'CIRCLE_NOT_FOUND');
      }
      expectError(
        await http().get(`/v1/invites/${code}`).set(auth(g.outsider)),
        404,
        'INVITE_INVALID',
      );
      const row = await prisma.circle.findUniqueOrThrow({
        where: { id: g.circle.id },
      });
      expect(row.deletedAt).not.toBeNull();
      const detail = dataOf<ReportDetail>(
        await adminGet(moderator, `/reports/${ids[0]}`),
      );
      expect(detail.target.circle?.closedAt).toBe(row.deletedAt!.toISOString());
      expect(detail.reports.every((r) => r.status === 'actioned')).toBe(true);
      // 5.4's close: members told, the reason kept for staff, the circle's own audit row.
      expect(
        await prisma.inboxItem.count({
          where: { userId: g.bisi.userId, title: { contains: 'was closed' } },
        }),
      ).toBe(1);
      expect(
        await prisma.auditLog.findFirstOrThrow({
          where: { action: 'circle.close', targetId: g.circle.id },
        }),
      ).toMatchObject({
        actorId: moderator.userId,
        meta: expect.objectContaining({ reason, reportId: ids[2] }) as object,
      });
      // A second report on a closed circle can still be resolved by closing again.
      await prisma.report.updateMany({
        where: { id: ids[0] },
        data: { status: ReportStatus.OPEN },
      });
      const again = await adminPost(moderator, `/reports/${ids[0]}/action`, {
        action: 'close_circle',
        reason,
      });
      expect(dataOf<ModerationResult>(again)).toMatchObject({ resolved: 1 });
      expect(
        await prisma.auditLog.count({
          where: { action: 'circle.close', targetId: g.circle.id },
        }),
      ).toBe(1);
    });

    it('remove_member on a circle report: the owner too, and the circle is handed over', async () => {
      const g = await familyCircle();
      const rep = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'circle', targetId: g.circle.id }),
      );
      const res = await adminPost(moderator, `/reports/${rep.id}/action`, {
        action: 'remove_member',
        userId: g.owner.userId,
      });
      expect(res.status).toBe(200);
      const circle = dataOf<Circle>(await getCircle(g.admin, g.circle.id));
      expect(circle.members.find((m) => m.id === g.admin.userId)?.badge).toBe(
        'owner',
      );
      expectError(
        await getCircle(g.owner, g.circle.id),
        404,
        'CIRCLE_NOT_FOUND',
      );
    });

    it('suspend_user from a user report: suspendedAt set, app sessions ended; staff only by a super admin', async () => {
      const g = await familyCircle();
      const ids = await reportedByThree(g, 'user', g.admin.userId);
      expect((await getCircle(g.admin, g.circle.id)).status).toBe(200);
      const res = await adminPost(moderator, `/reports/${ids[0]}/action`, {
        action: 'suspend_user',
        reason: 'Harassing members',
      });
      expect(dataOf<ModerationResult>(res)).toMatchObject({
        action: 'suspend_user',
        resolved: 3,
        userId: g.admin.userId,
      });
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: g.admin.userId },
      });
      expect(user.suspendedAt).not.toBeNull();
      // Their sessions are gone (a refresh would say ACCOUNT_SUSPENDED, 5.4).
      expectError(
        await getCircle(g.admin, g.circle.id),
        401,
        'SESSION_EXPIRED',
      );
      expect(
        await prisma.auditLog.count({
          where: { action: 'report.suspend-user', targetId: ids[0] },
        }),
      ).toBe(1);
      // 5.4's user page reads who suspended them and why from this row.
      expect(
        await prisma.auditLog.findFirstOrThrow({
          where: { action: 'user.suspend', targetId: g.admin.userId },
        }),
      ).toMatchObject({
        actorId: moderator.userId,
        targetType: 'user',
        meta: expect.objectContaining({
          reason: 'Harassing members',
        }) as object,
      });

      // A staff member reported in a circle: a moderator can't suspend them, a super admin can.
      const staffer = await newUser('Pastor Staff', StaffRole.SUPPORT);
      await prisma.circleMember.create({
        data: {
          circleId: g.circle.id,
          userId: staffer.userId,
          role: CircleRole.DOER,
        },
      });
      const staffReport = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'user', targetId: staffer.userId }),
      );
      expectError(
        await adminPost(moderator, `/reports/${staffReport.id}/action`, {
          action: 'suspend_user',
          reason: 'x',
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expect(
        (
          await adminPost(superAdmin, `/reports/${staffReport.id}/action`, {
            action: 'suspend_user',
            reason: 'x',
          })
        ).status,
      ).toBe(200);
    });

    it('a report whose item is gone (an old row): detail says so; hide and dismiss → REPORT_TARGET_GONE', async () => {
      const g = await familyCircle();
      const r = await ask(g.owner, g.circle.id);
      const rep = dataOf<ReportReceipt>(
        await report(g.bisi, { targetType: 'request', targetId: r.id }),
      );
      // the request goes without its reports, as before the Phase 5 fixes
      await prisma.circleRequest.delete({ where: { id: r.id } });
      const detail = dataOf<ReportDetail>(
        await adminGet(moderator, `/reports/${rep.id}`),
      );
      expect(detail.target).toMatchObject({
        exists: false,
        content: null,
        user: null,
      });
      expectError(
        await adminPost(moderator, `/reports/${rep.id}/action`, {
          action: 'hide',
        }),
        404,
        'REPORT_TARGET_GONE',
      );
      expectError(
        await adminPost(moderator, `/reports/${rep.id}/dismiss`),
        404,
        'REPORT_TARGET_GONE',
      );
    });
  });

  // ─── Reports go with their item (Phase 5 fixes) ──

  describe('reports go with their item', () => {
    const reportsAbout = (ids: string[]) =>
      prisma.report.count({ where: { targetId: { in: ids } } });
    const leave = (u: TestUser, circleId: string) =>
      http().delete(`/v1/circles/${circleId}/members/me`).set(auth(u));

    it('the author deletes a testimony or request: its reports go, open or handled', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.owner, g.circle.id);
      const r = await ask(g.admin, g.circle.id);
      await reportedByThree(g, 'testimony', t.id);
      const [handled] = await reportedByThree(g, 'request', r.id);
      await adminPost(moderator, `/reports/${handled}/dismiss`).expect(200);
      await http()
        .delete(`/v1/circles/${g.circle.id}/testimonies/${t.id}`)
        .set(auth(g.owner))
        .expect(204);
      await http()
        .delete(`/v1/circles/${g.circle.id}/requests/${r.id}`)
        .set(auth(g.admin))
        .expect(204);
      expect(await reportsAbout([t.id, r.id])).toBe(0);
      expectError(
        await adminGet(moderator, `/reports/${handled}`),
        404,
        'REPORT_NOT_FOUND',
      );
    });

    it('the author deletes their account: reports about their posts go too', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.ada, g.circle.id);
      const r = await ask(g.ada, g.circle.id);
      await report(g.bisi, { targetType: 'testimony', targetId: t.id }).expect(
        201,
      );
      await report(g.bisi, { targetType: 'request', targetId: r.id }).expect(
        201,
      );
      // someone else's post in the same circle keeps its report
      const kept = await shareTestimony(g.tobi, g.circle.id);
      await report(g.bisi, {
        targetType: 'testimony',
        targetId: kept.id,
      }).expect(201);
      await http()
        .delete('/v1/me')
        .set(auth(g.ada))
        .send({ password: PASSWORD })
        .expect(200);
      expect(await reportsAbout([t.id, r.id, g.ada.userId])).toBe(0);
      expect(await reportsAbout([kept.id])).toBe(1);
    });

    it('a circle deleted by its owner: reports about it and its posts go', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      const r = await ask(g.tobi, g.circle.id);
      await report(g.ada, { targetType: 'testimony', targetId: t.id }).expect(
        201,
      );
      await report(g.ada, { targetType: 'request', targetId: r.id }).expect(
        201,
      );
      await report(g.ada, {
        targetType: 'circle',
        targetId: g.circle.id,
      }).expect(201);
      await http()
        .delete(`/v1/circles/${g.circle.id}`)
        .set(auth(g.owner))
        .expect(204);
      expect(await reportsAbout([t.id, r.id, g.circle.id])).toBe(0);
    });

    it('the last member leaves: the circle is deleted and so are its reports', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      await report(g.ada, { targetType: 'testimony', targetId: t.id }).expect(
        201,
      );
      await report(g.ada, {
        targetType: 'circle',
        targetId: g.circle.id,
      }).expect(201);
      for (const u of [g.owner, g.admin, g.bisi, g.tobi, g.ada]) {
        expect([200, 204]).toContain((await leave(u, g.circle.id)).status);
      }
      expect(await prisma.circle.count({ where: { id: g.circle.id } })).toBe(0);
      expect(await reportsAbout([t.id, g.circle.id])).toBe(0);
    });

    it('a circle closed by staff keeps its reports (the circle still exists)', async () => {
      const g = await familyCircle();
      const t = await shareTestimony(g.bisi, g.circle.id);
      await report(g.ada, { targetType: 'testimony', targetId: t.id }).expect(
        201,
      );
      await adminPost(moderator, `/circles/${g.circle.id}/close`, {
        reason: 'Spam ring',
      }).expect(200);
      expect(await reportsAbout([t.id])).toBe(1);
    });
  });

  // ─── Privacy ──

  it('no note or reported text in any log line or audit row', async () => {
    expect(SECRETS.length).toBeGreaterThan(10);
    const logs = logLines.join('\n');
    const audit = JSON.stringify(
      await prisma.auditLog.findMany({
        where: {
          OR: [
            { action: { startsWith: 'report.' } },
            { actorId: { in: [moderator.userId, superAdmin.userId] } },
          ],
        },
      }),
    );
    for (const s of SECRETS) {
      expect(logs).not.toContain(s);
      expect(audit).not.toContain(s);
    }
    // The reports' notes are never stored in plain text either.
    const notes = (
      await prisma.report.findMany({
        where: { note: { not: null } },
        select: { note: true },
      })
    )
      .map((r) => r.note)
      .join('\n');
    for (const s of SECRETS) expect(notes).not.toContain(s);
  });
});

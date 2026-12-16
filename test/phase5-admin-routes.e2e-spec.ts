import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { CircleRole, StaffRole } from '../src/generated/prisma/enums';
import { MailService } from '../src/mail/mail.service';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { Testimony } from '../src/types/circle.types';
import type { ReportReceipt } from '../src/types/report.types';

/**
 * Phase 5 test agent: every `/v1/admin/*` route, read from the router, against the documented
 * roles (backend.md §19, build-plan 5.2–5.6): without a token, with an app token, with each
 * staff role, with a suspended super admin; staff tokens on every app route; ids in the path
 * vs ids in the body (IDOR).
 */

jest.setTimeout(240_000);

const DOMAIN = '@phase5-routes-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);

const { SUPER_ADMIN, MODERATOR, CONTENT_EDITOR, SUPPORT } = StaffRole;
const ANY = [MODERATOR, CONTENT_EDITOR, SUPPORT];
const SUPER: StaffRole[] = [];
const ROLES = [SUPER_ADMIN, MODERATOR, CONTENT_EDITOR, SUPPORT];

/** The documented roles of every admin route (SUPER_ADMIN always passes). */
const EXPECTED: Record<string, StaffRole[] | 'public'> = {
  'POST /v1/admin/auth/sign-in': 'public',
  'POST /v1/admin/auth/totp': 'public',
  'POST /v1/admin/auth/sign-out': ANY,
  'GET /v1/admin/me': ANY,
  'GET /v1/admin/overview': ANY,
  // 5.3 content
  'GET /v1/admin/sermons': [CONTENT_EDITOR],
  'GET /v1/admin/sermons/:id': [CONTENT_EDITOR],
  'PATCH /v1/admin/sermons/:id': [CONTENT_EDITOR],
  'GET /v1/admin/sermon-sync-runs': [CONTENT_EDITOR],
  'POST /v1/admin/sermon-sync-runs': [CONTENT_EDITOR],
  'GET /v1/admin/settings/today_sermon': [CONTENT_EDITOR],
  'PUT /v1/admin/settings/today_sermon': [CONTENT_EDITOR],
  'DELETE /v1/admin/settings/today_sermon': [CONTENT_EDITOR],
  'GET /v1/admin/challenges': [CONTENT_EDITOR],
  'GET /v1/admin/challenges/:id': [CONTENT_EDITOR],
  'POST /v1/admin/challenges': [CONTENT_EDITOR],
  'PATCH /v1/admin/challenges/:id': [CONTENT_EDITOR],
  'POST /v1/admin/challenges/:id/feature': [CONTENT_EDITOR],
  'DELETE /v1/admin/challenges/:id/feature': [CONTENT_EDITOR],
  'GET /v1/admin/plans': [CONTENT_EDITOR],
  'GET /v1/admin/plans/:id': [CONTENT_EDITOR],
  'POST /v1/admin/plans': [CONTENT_EDITOR],
  'PATCH /v1/admin/plans/:id': [CONTENT_EDITOR],
  'PUT /v1/admin/plans/order': [CONTENT_EDITOR],
  'POST /v1/admin/plans/:id/hide': [CONTENT_EDITOR],
  'POST /v1/admin/plans/:id/unhide': [CONTENT_EDITOR],
  'DELETE /v1/admin/plans/:id': [CONTENT_EDITOR],
  'GET /v1/admin/verses': [CONTENT_EDITOR],
  'GET /v1/admin/verses/stats': [CONTENT_EDITOR],
  'GET /v1/admin/verses/:id': [CONTENT_EDITOR],
  'POST /v1/admin/verses': [CONTENT_EDITOR],
  'PATCH /v1/admin/verses/:id': [CONTENT_EDITOR],
  'POST /v1/admin/verses/:id/approve': [CONTENT_EDITOR],
  'GET /v1/admin/settings/app_status': ANY,
  'PUT /v1/admin/settings/app_status': SUPER,
  'POST /v1/admin/engagement/run': SUPER,
  // 5.4 users and circles
  'GET /v1/admin/users': [SUPPORT, MODERATOR],
  'GET /v1/admin/users/:id': [SUPPORT, MODERATOR],
  'POST /v1/admin/users/:id/sign-out-all': [SUPPORT, MODERATOR],
  'POST /v1/admin/users/:id/suspend': [MODERATOR],
  'POST /v1/admin/users/:id/unsuspend': [MODERATOR],
  'DELETE /v1/admin/users/:id': [MODERATOR],
  'PATCH /v1/admin/users/:id/staff-role': SUPER,
  'GET /v1/admin/circles': [SUPPORT, MODERATOR],
  'GET /v1/admin/circles/:id': [SUPPORT, MODERATOR],
  'POST /v1/admin/circles/:id/close': [MODERATOR],
  'POST /v1/admin/circles/:id/transfer': [MODERATOR],
  'DELETE /v1/admin/circles/:id/members/:userId': [MODERATOR],
  // 5.5 reports
  'GET /v1/admin/reports': [MODERATOR],
  'GET /v1/admin/reports/:id': [MODERATOR],
  'POST /v1/admin/reports/:id/action': [MODERATOR],
  'POST /v1/admin/reports/:id/dismiss': [MODERATOR],
  // 5.6 campaigns (schedule / send: editors pass the guard, the handler checks the audience)
  'GET /v1/admin/campaigns': [CONTENT_EDITOR],
  'GET /v1/admin/campaigns/:id': [CONTENT_EDITOR],
  'GET /v1/admin/campaigns/:id/audience': [CONTENT_EDITOR],
  'POST /v1/admin/campaigns/audience': [CONTENT_EDITOR],
  'POST /v1/admin/campaigns': [CONTENT_EDITOR],
  'PATCH /v1/admin/campaigns/:id': [CONTENT_EDITOR],
  'POST /v1/admin/campaigns/:id/schedule': [CONTENT_EDITOR],
  'POST /v1/admin/campaigns/:id/send': [CONTENT_EDITOR],
  'POST /v1/admin/campaigns/:id/cancel': [CONTENT_EDITOR],
  // Phase 5 fixes: the audit log browser
  'GET /v1/admin/audit': SUPER,
};

type ErrorBody = { error: { code: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;
const statusAndCode = (res: request.Response) => [res.status, codeOf(res)];

type Route = { method: string; path: string };

describe('Phase 5 admin routes (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let passwordHash: string;
  let counter = 0;
  let routes: Route[] = [];
  const mail = { send: jest.fn(() => Promise.resolve()) };

  const http = () => request(app.getHttpServer());

  /** A path with every `:param` filled with a fresh UUID. */
  const fill = (path: string) =>
    path.replace(/:[A-Za-z]+/g, () => randomUUID());
  const send = (method: string, path: string, token?: string) => {
    const m = method.toLowerCase() as
      'get' | 'post' | 'put' | 'patch' | 'delete';
    const req = http()[m](path);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return m === 'get' ? req : req.send({});
  };

  async function newUser(role: StaffRole | null = null, suspended = false) {
    const email = `u-${++counter}-${RUN}${DOMAIN}`;
    const data = newUserData(app.get(CryptoService), {
      email,
      name: `Person ${counter}`,
      passwordHash,
    });
    await prisma.user.create({
      data: {
        ...data,
        staffRole: role,
        suspendedAt: suspended ? new Date() : null,
      },
    });
    return { id: data.id, email, name: `Person ${counter}` };
  }
  /** A fresh staff session for the user (each request may end it). */
  async function staffToken(userId: string): Promise<string> {
    const { sessionId } = await app
      .get(SessionService)
      .create(userId, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    return (
      await app
        .get(AccessTokenService)
        .sign({ userId, sessionId }, new Date(), 'admin')
    ).accessToken;
  }
  async function appToken(u: { id: string; email: string; name: string }) {
    return (
      await app.get(AuthService).startSession(
        {
          id: u.id,
          email: u.email,
          name: u.name,
          emailVerifiedAt: null,
          createdAt: new Date(),
          campus: null,
        },
        { platform: 'ios' },
      )
    ).accessToken;
  }

  const cleanUsers = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.circle.deleteMany({ where: { name: { contains: RUN } } });
    await prisma.report.deleteMany({ where: { reporterId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { targetId: { in: ids } }] },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue(mail)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    passwordHash = await hashPassword(PASSWORD);
    await cleanUsers();
    await redis.client.flushdb();

    // Every route Express knows, from its router.
    const express = nestApp.getHttpAdapter().getInstance() as {
      router?: { stack: unknown[] };
      _router?: { stack: unknown[] };
    };
    const stack = (express.router ?? express._router)!.stack as {
      route?: { path: string; methods: Record<string, boolean> };
    }[];
    routes = stack.flatMap((layer) =>
      layer.route
        ? Object.keys(layer.route.methods)
            .filter((m) => m !== '_all')
            .map((m) => ({ method: m.toUpperCase(), path: layer.route!.path }))
        : [],
    );
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  const adminRoutes = () =>
    routes.filter((r) => /^\/v1\/admin(\/|$)/.test(r.path));
  const key = (r: Route) => `${r.method} ${r.path}`;

  it('the router’s admin routes are exactly the documented ones', () => {
    expect(routes.length).toBeGreaterThan(80);
    expect(adminRoutes().map(key).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('without a token, and with an app token: 401 on every staff route', async () => {
    const u = await newUser();
    const appTok = await appToken(u);
    for (const r of adminRoutes()) {
      if (EXPECTED[key(r)] === 'public') continue;
      const none = await send(r.method, fill(r.path));
      expect([key(r), ...statusAndCode(none)]).toEqual([
        key(r),
        401,
        'UNAUTHORIZED',
      ]);
      const withApp = await send(r.method, fill(r.path), appTok);
      expect([key(r), withApp.status]).toEqual([key(r), 401]);
      // The URL spelled in capitals is still a staff route.
      const upper = await send(
        r.method,
        fill(r.path).replace('/v1/admin', '/v1/ADMIN'),
        appTok,
      );
      expect([key(r), upper.status]).toEqual([key(r), 401]);
    }
  });

  it('the role matrix: each role passes or gets 403 STAFF_ROLE_REQUIRED as documented, and a refusal writes no audit row', async () => {
    const people = {} as Record<StaffRole, string>;
    const failures: string[] = [];
    for (const r of adminRoutes()) {
      const allowed = EXPECTED[key(r)];
      if (allowed === 'public') continue;
      for (const role of ROLES) {
        // A fresh person per request keeps clear of the per-user rate limit.
        people[role] = (await newUser(role)).id;
        const token = await staffToken(people[role]);
        const audits = await prisma.auditLog.count({
          where: { actorId: people[role] },
        });
        const res = await send(r.method, fill(r.path), token);
        const pass = role === SUPER_ADMIN || allowed.includes(role);
        const refused =
          res.status === 403 && codeOf(res) === 'STAFF_ROLE_REQUIRED';
        if (pass && (refused || res.status === 401 || res.status >= 500)) {
          failures.push(`${key(r)} ${role}: ${res.status} ${codeOf(res)}`);
        }
        if (!pass) {
          if (!refused) {
            failures.push(`${key(r)} ${role}: ${res.status} ${codeOf(res)}`);
          }
          const after = await prisma.auditLog.count({
            where: { actorId: people[role] },
          });
          if (after !== audits) failures.push(`${key(r)} ${role}: audited`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('a suspended super admin gets 403 ACCOUNT_SUSPENDED on every staff route (and the session ends)', async () => {
    const sa = await newUser(SUPER_ADMIN, true);
    for (const r of adminRoutes()) {
      if (EXPECTED[key(r)] === 'public') continue;
      const token = await staffToken(sa.id);
      const res = await send(r.method, fill(r.path), token);
      expect([key(r), ...statusAndCode(res)]).toEqual([
        key(r),
        403,
        'ACCOUNT_SUSPENDED',
      ]);
      const again = await send('GET', '/v1/admin/me', token);
      expect(statusAndCode(again)).toEqual([401, 'SESSION_EXPIRED']);
    }
  });

  it('a staff token on every app route: refused wherever a signed-in user is needed', async () => {
    const sa = await newUser(SUPER_ADMIN);
    const failures: string[] = [];
    for (const r of routes) {
      if (/^\/v1\/admin(\/|$)/.test(r.path)) continue;
      // The catch-all 404 route (`/v1{/*splat}`) and HEAD / CONNECT aren't app routes.
      if (
        r.path.includes('{') ||
        !/^(GET|POST|PUT|PATCH|DELETE)$/.test(r.method)
      )
        continue;
      const path = fill(r.path);
      try {
        const none = await send(r.method, path);
        if (none.status !== 401) continue; // public: a token changes nothing
        const res = await send(r.method, path, await staffToken(sa.id));
        if (res.status !== 401) {
          failures.push(`${key(r)}: ${res.status} ${codeOf(res)}`);
        }
      } catch (err) {
        failures.push(`${key(r)}: ${(err as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  describe('ids in the path vs ids in the body', () => {
    async function circleWith(
      owner: { id: string },
      members: { id: string }[],
    ) {
      const circle = await prisma.circle.create({
        data: {
          name: `P5 routes ${RUN}`,
          type: 'GROUP',
          maxMembers: 12,
          members: {
            create: [
              { userId: owner.id, role: CircleRole.DOER, badge: 'OWNER' },
              ...members.map((m) => ({ userId: m.id, role: CircleRole.DOER })),
            ],
          },
        },
      });
      return circle.id;
    }

    it('staff circle routes refuse a member of another circle', async () => {
      const mod = await newUser(MODERATOR);
      const [a, b, c, d] = await Promise.all([
        newUser(),
        newUser(),
        newUser(),
        newUser(),
      ]);
      const circleA = await circleWith(a, [b]);
      await circleWith(c, [d]);
      const t = await staffToken(mod.id);
      const transfer = await http()
        .post(`/v1/admin/circles/${circleA}/transfer`)
        .set('Authorization', `Bearer ${t}`)
        .send({ userId: d.id });
      expect(statusAndCode(transfer)).toEqual([404, 'MEMBER_NOT_FOUND']);
      const remove = await http()
        .delete(`/v1/admin/circles/${circleA}/members/${d.id}`)
        .set('Authorization', `Bearer ${t}`);
      expect(statusAndCode(remove)).toEqual([404, 'MEMBER_NOT_FOUND']);
      expect(
        await prisma.circleMember.count({
          where: { userId: d.id, leftAt: null },
        }),
      ).toBe(1);
    });

    it('report actions stay on the report’s own circle and person', async () => {
      const mod = await newUser(MODERATOR);
      const [a, b, c, d] = await Promise.all([
        newUser(),
        newUser(),
        newUser(),
        newUser(),
      ]);
      const circleA = await circleWith(a, [b]);
      const circleC = await circleWith(c, [d]);
      const bTok = await appToken(b);
      const post = (path: string, body: object) =>
        http()
          .post(`/v1${path}`)
          .set('Authorization', `Bearer ${bTok}`)
          .set('Idempotency-Key', randomUUID())
          .send(body);
      // B reports their circle and A (both visible to B).
      const circleReport = dataOf<ReportReceipt>(
        await post('/reports', {
          targetType: 'circle',
          targetId: circleA,
          reason: 'spam',
        }).expect(201),
      ).id;
      const userReport = dataOf<ReportReceipt>(
        await post('/reports', {
          targetType: 'user',
          targetId: a.id,
          reason: 'spam',
        }).expect(201),
      ).id;
      // B can't report a circle or person they don't share.
      expect(
        statusAndCode(
          await post('/reports', {
            targetType: 'circle',
            targetId: circleC,
            reason: 'spam',
          }),
        ),
      ).toEqual([404, 'CIRCLE_NOT_FOUND']);
      expect(
        statusAndCode(
          await post('/reports', {
            targetType: 'user',
            targetId: d.id,
            reason: 'spam',
          }),
        ),
      ).toEqual([404, 'MEMBER_NOT_FOUND']);

      const t = await staffToken(mod.id);
      const act = (id: string, body: object) =>
        http()
          .post(`/v1/admin/reports/${id}/action`)
          .set('Authorization', `Bearer ${t}`)
          .send(body);
      // Another circle's member from the circle's report; another circle for the person.
      expect(
        statusAndCode(
          await act(circleReport, {
            action: 'suspend_user',
            userId: d.id,
            reason: 'x',
          }),
        ),
      ).toEqual([404, 'MEMBER_NOT_FOUND']);
      expect(
        statusAndCode(
          await act(userReport, {
            action: 'close_circle',
            circleId: circleC,
            reason: 'x',
          }),
        ),
      ).toEqual([404, 'MEMBER_NOT_FOUND']);
      expect(
        statusAndCode(
          await act(userReport, { action: 'remove_member', circleId: circleC }),
        ),
      ).toEqual([404, 'MEMBER_NOT_FOUND']);
      // Nothing happened to the other circle or its people.
      const other = await prisma.circle.findUniqueOrThrow({
        where: { id: circleC },
      });
      expect(other.deletedAt).toBeNull();
      const dRow = await prisma.user.findUniqueOrThrow({ where: { id: d.id } });
      expect(dRow.suspendedAt).toBeNull();
      expect(
        await prisma.report.count({
          where: { id: { in: [circleReport, userReport] }, status: 'OPEN' },
        }),
      ).toBe(2);
    });

    it('a testimony report’s action ignores circle and user ids in the body', async () => {
      const mod = await newUser(MODERATOR);
      const [a, b, c, d] = await Promise.all([
        newUser(),
        newUser(),
        newUser(),
        newUser(),
      ]);
      const circleA = await circleWith(a, [b]);
      const circleC = await circleWith(c, [d]);
      const aTok = await appToken(a);
      const bTok = await appToken(b);
      const t = dataOf<Testimony>(
        await http()
          .post(`/v1/circles/${circleA}/testimonies`)
          .set('Authorization', `Bearer ${aTok}`)
          .set('Idempotency-Key', randomUUID())
          .send({ answered: 'A job', text: 'I got it' })
          .expect(201),
      );
      const rid = dataOf<ReportReceipt>(
        await http()
          .post('/v1/reports')
          .set('Authorization', `Bearer ${bTok}`)
          .set('Idempotency-Key', randomUUID())
          .send({ targetType: 'testimony', targetId: t.id, reason: 'spam' })
          .expect(201),
      ).id;
      const res = await http()
        .post(`/v1/admin/reports/${rid}/action`)
        .set('Authorization', `Bearer ${await staffToken(mod.id)}`)
        .send({ action: 'remove_member', circleId: circleC, userId: d.id });
      expect(res.status).toBe(200);
      expect(dataOf<{ circleId: string; userId: string }>(res)).toMatchObject({
        circleId: circleA,
        userId: a.id,
      });
      expect(
        await prisma.circleMember.count({
          where: { circleId: circleC, leftAt: null },
        }),
      ).toBe(2);
    });
  });
});

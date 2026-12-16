import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { ActorType, StaffRole } from '../src/generated/prisma/enums';
import { MailService } from '../src/mail/mail.service';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AdminPage } from '../src/types/admin-content.types';
import type { AdminAuditEntry } from '../src/types/admin.types';

// GET /v1/admin/audit (Phase 5 fixes): filters, keyset pages, actors, not audited

jest.setTimeout(60_000);

const DOMAIN = '@admin-audit-e2e.test';
const RUN = Date.now().toString(36);
const ACTION = `test-${RUN}`;

type ErrorBody = { error: { code: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;

describe('Admin audit log (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let counter = 0;
  const mail = { send: jest.fn(() => Promise.resolve()) };
  const http = () => request(app.getHttpServer());

  async function newStaff(role: StaffRole | null) {
    const n = ++counter;
    const email = `u-${n}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email,
          name: `Staff ${n}`,
          passwordHash: await hashPassword('quiet morning bread 7'),
        }),
        staffRole: role,
      },
    });
    const { sessionId } = await app
      .get(SessionService)
      .create(user.id, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    const { accessToken } = await app
      .get(AccessTokenService)
      .sign({ userId: user.id, sessionId }, new Date(), 'admin');
    return { id: user.id, email, name: `Staff ${n}`, access: accessToken };
  }

  const list = (s: { access: string }, query: Record<string, string>) =>
    http()
      .get('/v1/admin/audit')
      .query(query)
      .set('Authorization', `Bearer ${s.access}`);

  const clean = async () => {
    await prisma.auditLog.deleteMany({
      where: { action: { startsWith: ACTION } },
    });
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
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
    await clean();
  });

  afterAll(async () => {
    if (prisma) await clean();
    await app.get(RedisService)?.client.flushdb();
    await app?.close();
  });

  it('filters, pages newest first with ties, names live actors, and writes no row itself', async () => {
    const sa = await newStaff(StaffRole.SUPER_ADMIN);
    const mod = await newStaff(StaffRole.MODERATOR);
    const gone = await newStaff(StaffRole.MODERATOR);
    const t0 = new Date('2026-03-01T10:00:00.000Z');
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    // five rows; two share a time (the id breaks the tie)
    await prisma.auditLog.createMany({
      data: [
        {
          actorType: ActorType.STAFF,
          actorId: mod.id,
          action: `${ACTION}.a`,
          targetType: 'circle',
          targetId: 'c-1',
          meta: { n: 1 },
          createdAt: at(0),
        },
        {
          actorType: ActorType.STAFF,
          actorId: mod.id,
          action: `${ACTION}.b`,
          targetType: 'user',
          targetId: 'u-1',
          meta: { n: 2 },
          createdAt: at(1),
        },
        {
          actorType: ActorType.STAFF,
          actorId: gone.id,
          action: `${ACTION}.a`,
          targetType: 'circle',
          targetId: 'c-2',
          meta: { n: 3 },
          createdAt: at(2),
        },
        {
          actorType: ActorType.SYSTEM,
          actorId: null,
          action: `${ACTION}.a`,
          meta: { n: 4 },
          createdAt: at(2),
        },
        {
          actorType: ActorType.STAFF,
          actorId: mod.id,
          action: `${ACTION}.a`,
          targetType: 'circle',
          targetId: 'c-1',
          meta: { n: 5 },
          createdAt: at(3),
        },
      ],
    });
    // the actor's account goes: the row stays, its actor shows as null
    await prisma.user.delete({ where: { id: gone.id } });
    await prisma.auditLog.updateMany({
      where: { actorId: gone.id },
      data: { actorId: null },
    });

    const ours = { from: t0.toISOString(), to: at(3).toISOString() };
    const before = await prisma.auditLog.count();

    // pages of two, newest first, every row once
    const seen: AdminAuditEntry[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await list(sa, {
        ...ours,
        limit: '2',
        ...(cursor && { cursor }),
      }).expect(200);
      const page = dataOf<AdminPage<AdminAuditEntry>>(res);
      seen.push(...page.items.filter((i) => i.action.startsWith(ACTION)));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.map((i) => (i.meta as { n: number }).n)).toEqual(
      expect.arrayContaining([5, 3, 4, 2, 1]),
    );
    expect(seen).toHaveLength(5);
    const times = seen.map((i) => i.at);
    expect([...times].sort().reverse()).toEqual(times);

    const byN = new Map(seen.map((i) => [(i.meta as { n: number }).n, i]));
    expect(byN.get(1)).toMatchObject({
      actorType: 'STAFF',
      actorId: mod.id,
      actor: { id: mod.id, name: mod.name, email: mod.email },
      targetType: 'circle',
      targetId: 'c-1',
    });
    expect(byN.get(3)).toMatchObject({ actorId: null, actor: null });
    expect(byN.get(4)).toMatchObject({ actorType: 'SYSTEM', actor: null });

    const ns = async (q: Record<string, string>) =>
      dataOf<AdminPage<AdminAuditEntry>>(
        await list(sa, { ...ours, ...q }).expect(200),
      )
        .items.filter((i) => i.action.startsWith(ACTION))
        .map((i) => (i.meta as { n: number }).n);
    expect(await ns({ actor: mod.id.toUpperCase() })).toEqual([5, 2, 1]);
    expect(await ns({ action: `${ACTION}.b` })).toEqual([2]);
    expect(await ns({ targetType: 'circle', targetId: 'c-1' })).toEqual([5, 1]);
    expect(await ns({ targetType: 'user' })).toEqual([2]);
    expect(
      await ns({ from: at(1).toISOString(), to: at(2).toISOString() }),
    ).toEqual(expect.arrayContaining([2, 3, 4]));

    // reading the log is not audited
    expect(await prisma.auditLog.count()).toBe(before);

    // super admins only; bad input is a 400
    const refused = await list(mod, {});
    expect([refused.status, codeOf(refused)]).toEqual([
      403,
      'STAFF_ROLE_REQUIRED',
    ]);
    const bad: Record<string, string>[] = [
      { cursor: 'not-a-cursor' },
      { from: 'yesterday' },
      { actor: 'nobody' },
      { limit: '0' },
      { from: at(3).toISOString(), to: at(0).toISOString() },
    ];
    for (const q of bad) {
      const res = await list(sa, q);
      expect([JSON.stringify(q), res.status, codeOf(res)]).toEqual([
        JSON.stringify(q),
        400,
        'VALIDATION_FAILED',
      ]);
    }
  });
});

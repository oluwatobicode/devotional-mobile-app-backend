import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import {
  AuthProvider,
  CircleBadge,
  CircleRole,
  EngagementSegment,
  ReportTarget,
  StaffRole,
} from '../src/generated/prisma/enums';
import { MailService } from '../src/mail/mail.service';
import { ADMIN_CLOCK } from '../src/modules/admin/admin.clock';
import { TOTP_SECRET_CONTEXT } from '../src/modules/admin/auth/admin-auth.constants';
import { base32Decode, totp } from '../src/modules/admin/auth/totp';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  AppleAuthService,
  AppleTokenError,
  type AppleProfile,
} from '../src/modules/auth/apple-auth.service';
import { assertNotLastSuperAdmin } from '../src/modules/admin/users/staff-rules';
import { AuthService } from '../src/modules/auth/auth.service';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from '../src/modules/auth/google-auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AdminSession, AdminSignInStep } from '../src/types/admin.types';
import type { AdminPage } from '../src/types/admin-content.types';
import type {
  AdminCircleDetail,
  AdminCircleListItem,
  AdminUserDetail,
  AdminUserListItem,
} from '../src/types/admin-users.types';
import type { AuthResult } from '../src/types/auth.types';
import type { Circle } from '../src/types/circle.types';

/**
 * Block 5.4: staff panel users and circles. Suspension (every sign-in path, refresh,
 * live app and staff sessions), user search and detail (no private text, audited view),
 * staff role rules, deletion through the 2.7 path, and circle close / transfer / member
 * removal with their notifications and the invite renewal.
 */

class FakeGoogle {
  isConfigured = () => true;
  verifyIdToken(idToken: string): Promise<GoogleProfile> {
    try {
      return Promise.resolve(JSON.parse(idToken) as GoogleProfile);
    } catch {
      return Promise.reject(new GoogleTokenError('bad token'));
    }
  }
}

class FakeApple {
  isConfigured = () => true;
  canExchangeCodes = () => false;
  revokeRefreshToken = jest.fn(() => Promise.resolve());
  verifyIdentityToken(identityToken: string): Promise<AppleProfile> {
    try {
      return Promise.resolve(JSON.parse(identityToken) as AppleProfile);
    } catch {
      return Promise.reject(new AppleTokenError('bad token'));
    }
  }
}

jest.setTimeout(120_000);

const DOMAIN = '@admin-users-e2e.test';
const RUN = `e2e-admin-users-${Date.now()}`;
const PASSWORD = 'quiet morning bread 7';
type ErrorBody = { error: { code: string; message: string } };

let ipCounter = 0;
const nextIp = () =>
  `10.54.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

describe('Admin: users and circles (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  let sessions: SessionService;
  let passwordHash: string;
  const mail = { send: jest.fn(() => Promise.resolve()) };
  /** The staff clock: moved 30 s per staff sign-in so each TOTP step is fresh. */
  let now = new Date();
  let counter = 0;
  const secrets = new Map<string, Buffer>();

  const http = () => request(app.getHttpServer());
  const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  const newEmail = (tag: string) =>
    `${tag}-${Date.now()}-${++counter}${DOMAIN}`;

  /** A password user straight in the database. */
  async function newUser(name = 'Ada Member', role: StaffRole | null = null) {
    const email = newEmail('u');
    const data = newUserData(crypto, { email, name, passwordHash });
    await prisma.user.create({ data: { ...data, staffRole: role } });
    return { id: data.id, email, name };
  }

  /** An app session for the user (as any sign-in makes one). */
  const appSession = (user: { id: string; email: string; name: string }) =>
    app.get(AuthService).startSession(
      {
        id: user.id,
        email: user.email,
        name: user.name,
        emailVerifiedAt: null,
        createdAt: new Date(),
        campus: null,
      },
      { platform: 'ios' },
    );

  /** A staff member with two-factor already on (secret known to the test). */
  async function newStaff(role: StaffRole, name = 'Staff Person') {
    const user = await newUser(name, role);
    const secret = randomBytes(20);
    const enc = await crypto.encryptFor(
      user.id,
      secret.toString('base64'),
      TOTP_SECRET_CONTEXT,
    );
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEnc: Uint8Array.from(enc),
        totpEnabledAt: new Date(),
      },
    });
    secrets.set(user.email, secret);
    return user;
  }

  const staffPasswordStep = (email: string) =>
    http()
      .post('/v1/admin/auth/sign-in')
      .set('X-Forwarded-For', nextIp())
      .send({ email, password: PASSWORD });
  const staffTotpStep = (email: string, ticket: string) => {
    now = new Date(now.getTime() + 30_000);
    return http()
      .post('/v1/admin/auth/totp')
      .set('X-Forwarded-For', nextIp())
      .send({ ticket, code: totp(secrets.get(email)!, now.getTime()) });
  };
  async function staffToken(email: string): Promise<string> {
    const step = dataOf<AdminSignInStep>(
      await staffPasswordStep(email).expect(200),
    );
    const res = await staffTotpStep(email, step.ticket).expect(200);
    return dataOf<AdminSession>(res).accessToken;
  }

  const admin = (token: string) => ({
    get: (path: string) =>
      http().get(`/v1/admin${path}`).set('Authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) =>
      http()
        .post(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${token}`)
        .send(body),
    patch: (path: string, body: object) =>
      http()
        .patch(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${token}`)
        .send(body),
    delete: (path: string, body?: object) => {
      const req = http()
        .delete(`/v1/admin${path}`)
        .set('Authorization', `Bearer ${token}`);
      return body ? req.send(body) : req;
    },
  });

  const appGet = (path: string, token: string) =>
    http().get(`/v1${path}`).set('Authorization', `Bearer ${token}`);
  const refresh = (refreshToken: string) =>
    http().post('/v1/auth/refresh').send({ refreshToken });
  const emailSignIn = (email: string, password = PASSWORD) =>
    http()
      .post('/v1/auth/sign-in')
      .set('X-Forwarded-For', nextIp())
      .send({ email, password });

  const liveSessionIds = (userId: string) =>
    redis.client.smembers(`user-sessions:${userId}`);

  const auditRows = (action: string, targetId?: string | null) =>
    prisma.auditLog.findMany({
      where: { action, ...(targetId !== undefined && { targetId }) },
      orderBy: { createdAt: 'asc' },
    });

  const inbox = (userId: string) =>
    prisma.inboxItem.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });

  const cleanUsers = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.circle.deleteMany({
      where: { name: { startsWith: 'E2E admin' } },
    });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { targetId: { in: ids } }] },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

  /** No super admins yet (earlier tests' ones are demoted), so counts in a test are exact. */
  const noSuperAdmins = () =>
    prisma.user.updateMany({
      where: { staffRole: StaffRole.SUPER_ADMIN },
      data: { staffRole: null },
    });

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ADMIN_CLOCK)
      .useValue(() => now)
      .overrideProvider(GoogleAuthService)
      .useValue(new FakeGoogle())
      .overrideProvider(AppleAuthService)
      .useValue(new FakeApple())
      .overrideProvider(MailService)
      .useValue(mail)
      .compile();
    const nest = moduleFixture.createNestApplication<NestExpressApplication>();
    configureApp(nest);
    await nest.init();
    app = nest;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    crypto = app.get(CryptoService);
    sessions = app.get(SessionService);
    passwordHash = await hashPassword(PASSWORD);
    await cleanUsers();
    await noSuperAdmins();
  });

  afterAll(async () => {
    await cleanUsers();
    await redis.client.flushdb();
    await app.close();
  });

  beforeEach(async () => {
    await redis.client.flushdb();
    mail.send.mockClear();
  });

  // ─── Suspension ─────────────────────────────────────────────

  describe('suspension', () => {
    it('blocks email sign-in and refresh, ends live sessions at once, and unsuspend lets them back in', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR);
      const token = await staffToken(moderator.email);
      const user = await newUser('Kemi Suspended');

      // Two phones signed in.
      const phoneA = dataOf<AuthResult>(
        await emailSignIn(user.email).expect(200),
      );
      const phoneB = dataOf<AuthResult>(
        await emailSignIn(user.email).expect(200),
      );
      await appGet('/me', phoneA.accessToken).expect(200);
      expect(await liveSessionIds(user.id)).toHaveLength(2);

      const reason = `Spam in circles ${RUN}`;
      const res = await admin(token)
        .post(`/users/${user.id}/suspend`, { reason })
        .expect(200);
      expect(dataOf(res)).toMatchObject({
        id: user.id,
        changed: true,
        sessionsEnded: 2,
      });

      // Live sessions end at once.
      expectError(
        await appGet('/me', phoneA.accessToken),
        401,
        'SESSION_EXPIRED',
      );
      expectError(
        await appGet('/me', phoneB.accessToken),
        401,
        'SESSION_EXPIRED',
      );
      expect(await liveSessionIds(user.id)).toHaveLength(0);

      // Refresh says why (both phones), and a replay too.
      const refused = await refresh(phoneA.refreshToken);
      expectError(refused, 403, 'ACCOUNT_SUSPENDED');
      expect(errorOf(refused).message).toBe(
        'Your account has been suspended. Contact support if you think this is a mistake.',
      );
      expect(JSON.stringify(refused.body)).not.toContain(reason);
      expectError(await refresh(phoneB.refreshToken), 403, 'ACCOUNT_SUSPENDED');
      expectError(await refresh(phoneA.refreshToken), 403, 'ACCOUNT_SUSPENDED');

      // Sign-in: the right password says suspended; a wrong one says nothing new.
      const signIn = await emailSignIn(user.email);
      expectError(signIn, 403, 'ACCOUNT_SUSPENDED');
      expect(JSON.stringify(signIn.body)).not.toContain(reason);
      expectError(
        await emailSignIn(user.email, 'not the password 9'),
        401,
        'WRONG_CREDENTIALS',
      );
      // The refused sign-in left no session behind.
      expect(await liveSessionIds(user.id)).toHaveLength(0);

      // Audited in the same transaction, with the reason (staff only).
      const [row] = await auditRows('user.suspend', user.id);
      expect(row).toMatchObject({
        actorType: 'STAFF',
        actorId: moderator.id,
        targetType: 'user',
      });
      expect(row.meta).toMatchObject({ reason, alreadySuspended: false });
      expect(
        await prisma.auditLog.count({
          where: { targetId: user.id, action: { startsWith: 'POST' } },
        }),
      ).toBe(0);

      // Suspending again changes nothing but sweeps again.
      const again = await admin(token)
        .post(`/users/${user.id}/suspend`, { reason: 'again' })
        .expect(200);
      expect(dataOf(again)).toMatchObject({ changed: false });

      // A reason is required.
      expectError(
        await admin(token).post(`/users/${user.id}/suspend`, {}),
        400,
        'VALIDATION_FAILED',
      );

      // Unsuspend: sign-in works again; old refresh tokens are just ended sessions.
      const lifted = await admin(token)
        .post(`/users/${user.id}/unsuspend`)
        .expect(200);
      expect(dataOf(lifted)).toMatchObject({
        changed: true,
        suspendedAt: null,
      });
      expect(await auditRows('user.unsuspend', user.id)).toHaveLength(1);
      expectError(await refresh(phoneB.refreshToken), 401, 'SESSION_EXPIRED');
      const back = dataOf<AuthResult>(
        await emailSignIn(user.email).expect(200),
      );
      await appGet('/me', back.accessToken).expect(200);
      await refresh(back.refreshToken).expect(200);
    });

    it('blocks Google and Apple sign-in', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR);
      const token = await staffToken(moderator.email);
      const google = await newUser('Gbenga Google');
      const apple = await newUser('Ada Apple');
      const gSub = `${RUN}-g-${counter}`;
      const aSub = `${RUN}-a-${counter}`;
      await prisma.authIdentity.create({
        data: {
          userId: google.id,
          provider: AuthProvider.GOOGLE,
          providerUserId: gSub,
          email: google.email,
        },
      });
      await prisma.authIdentity.create({
        data: {
          userId: apple.id,
          provider: AuthProvider.APPLE,
          providerUserId: aSub,
          email: apple.email,
        },
      });
      const googleSignIn = () =>
        http()
          .post('/v1/auth/google')
          .send({
            idToken: JSON.stringify({
              sub: gSub,
              email: google.email,
              emailVerified: true,
            }),
            timezone: 'Africa/Lagos',
          });
      const appleSignIn = () =>
        http()
          .post('/v1/auth/apple')
          .send({
            identityToken: JSON.stringify({
              sub: aSub,
              email: apple.email,
              emailVerified: true,
              isPrivateEmail: false,
            }),
            timezone: 'Africa/Lagos',
          });
      await googleSignIn().expect(200);
      await appleSignIn().expect(200);

      for (const u of [google, apple]) {
        await admin(token)
          .post(`/users/${u.id}/suspend`, { reason: 'abuse' })
          .expect(200);
      }
      expectError(await googleSignIn(), 403, 'ACCOUNT_SUSPENDED');
      expectError(await appleSignIn(), 403, 'ACCOUNT_SUSPENDED');
      expect(await liveSessionIds(google.id)).toHaveLength(0);
      expect(await liveSessionIds(apple.id)).toHaveLength(0);
    });

    it('a sign-in racing the suspension: the session made before the flag is swept, one made after refuses itself', async () => {
      const user = await newUser('Race Person');
      // Flag set without the sweep (as if the suspension committed while a sign-in
      // was between reading the user and storing its session).
      await prisma.user.update({
        where: { id: user.id },
        data: { suspendedAt: new Date() },
      });
      await expect(appSession(user)).rejects.toMatchObject({
        error: { code: 'ACCOUNT_SUSPENDED' },
      });
      expect(await liveSessionIds(user.id)).toHaveLength(0);

      // A session that slipped through before the flag: refresh refuses and ends it.
      await prisma.user.update({
        where: { id: user.id },
        data: { suspendedAt: null },
      });
      const slipped = await appSession(user);
      await prisma.user.update({
        where: { id: user.id },
        data: { suspendedAt: new Date() },
      });
      expectError(
        await refresh(slipped.refreshToken),
        403,
        'ACCOUNT_SUSPENDED',
      );
      expect(await liveSessionIds(user.id)).toHaveLength(0);
    });

    it('ends staff access: live staff sessions, the password step, a ticket from before, and the guard', async () => {
      const superAdmin = await newStaff(StaffRole.SUPER_ADMIN, 'Boss');
      const moderator = await newStaff(StaffRole.MODERATOR, 'Mod');
      const target = await newStaff(StaffRole.MODERATOR, 'Target Mod');
      const bossToken = await staffToken(superAdmin.email);
      const modToken = await staffToken(moderator.email);
      const targetToken = await staffToken(target.email);
      const targetApp = await appSession(target);
      await admin(targetToken).get('/me').expect(200);

      // A moderator can't suspend staff; nobody suspends themselves.
      expectError(
        await admin(modToken).post(`/users/${target.id}/suspend`, {
          reason: 'x',
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await admin(bossToken).post(`/users/${superAdmin.id}/suspend`, {
          reason: 'x',
        }),
        403,
        'STAFF_SELF_ACTION',
      );

      // A ticket from before the suspension.
      const before = dataOf<AdminSignInStep>(
        await staffPasswordStep(target.email).expect(200),
      );

      const res = await admin(bossToken)
        .post(`/users/${target.id}/suspend`, { reason: 'left the team' })
        .expect(200);
      expect(dataOf(res)).toMatchObject({ sessionsEnded: 2 });

      expectError(await admin(targetToken).get('/me'), 401, 'SESSION_EXPIRED');
      expectError(
        await appGet('/me', targetApp.accessToken),
        401,
        'SESSION_EXPIRED',
      );
      expectError(
        await staffPasswordStep(target.email),
        403,
        'ACCOUNT_SUSPENDED',
      );
      expectError(
        await staffTotpStep(target.email, before.ticket),
        403,
        'ACCOUNT_SUSPENDED',
      );
      // Not staff at all → the same answer as a wrong password, suspended or not.
      expectError(
        await http()
          .post('/v1/admin/auth/sign-in')
          .set('X-Forwarded-For', nextIp())
          .send({ email: target.email, password: 'wrong password 99' }),
        401,
        'WRONG_CREDENTIALS',
      );

      // The guard: a staff session that exists while suspended is refused and ended.
      await admin(bossToken).post(`/users/${target.id}/unsuspend`).expect(200);
      const fresh = await staffToken(target.email);
      await prisma.user.update({
        where: { id: target.id },
        data: { suspendedAt: new Date() },
      });
      expectError(await admin(fresh).get('/me'), 403, 'ACCOUNT_SUSPENDED');
      expect(await liveSessionIds(target.id)).toHaveLength(0);
    });
  });

  // ─── Users ──────────────────────────────────────────────────

  describe('users', () => {
    it('search by email, name or id, with filters and cursor pages; roles', async () => {
      const support = await newStaff(StaffRole.SUPPORT);
      const editor = await newStaff(StaffRole.CONTENT_EDITOR);
      const token = await staffToken(support.email);
      const tag = `Zebedee${counter}`;
      const a = await newUser(`${tag} One`);
      const b = await newUser(`${tag} Two`);
      await prisma.user.update({
        where: { id: a.id },
        data: { suspendedAt: new Date() },
      });

      const byName = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token).get(`/users?q=${tag.toLowerCase()}`).expect(200),
      );
      expect(byName.items.map((u) => u.id).sort()).toEqual([a.id, b.id].sort());
      expect(byName.items[0]).not.toHaveProperty('passwordHash');

      const byEmail = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token)
          .get(`/users?q=${encodeURIComponent(b.email.toUpperCase())}`)
          .expect(200),
      );
      expect(byEmail.items.map((u) => u.id)).toEqual([b.id]);

      const byId = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token).get(`/users?q=${a.id}`).expect(200),
      );
      expect(byId.items).toEqual([
        expect.objectContaining({
          id: a.id,
          suspendedAt: expect.any(String) as string,
        }),
      ]);

      const suspended = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token).get(`/users?q=${tag}&suspended=true`).expect(200),
      );
      expect(suspended.items.map((u) => u.id)).toEqual([a.id]);

      const page1 = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token).get(`/users?q=${tag}&limit=1`).expect(200),
      );
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).toEqual(expect.any(String));
      const page2 = dataOf<AdminPage<AdminUserListItem>>(
        await admin(token)
          .get(`/users?q=${tag}&limit=1&cursor=${page1.nextCursor}`)
          .expect(200),
      );
      expect(page2.items).toHaveLength(1);
      expect(page2.nextCursor).toBeNull();
      expect(page2.items[0].id).not.toBe(page1.items[0].id);

      // A content editor can't read users.
      const editorToken = await staffToken(editor.email);
      expectError(
        await admin(editorToken).get('/users'),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await admin(editorToken).get(`/users/${a.id}`),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      // Support can't suspend or delete.
      expectError(
        await admin(token).post(`/users/${b.id}/suspend`, { reason: 'x' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await admin(token).delete(`/users/${b.id}`, { reason: 'x' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
    });

    it('detail: account, methods, engagement, counts, circles; no private text or secrets; an audited view', async () => {
      const support = await newStaff(StaffRole.SUPPORT);
      const token = await staffToken(support.email);
      const user = await newUser('Private Person');
      const friend = await newUser('Friend Person');
      await prisma.authIdentity.create({
        data: {
          userId: user.id,
          provider: AuthProvider.GOOGLE,
          providerUserId: `${RUN}-detail-${counter}`,
          email: user.email,
        },
      });
      await prisma.userEngagement.create({
        data: {
          userId: user.id,
          segment: EngagementSegment.ACTIVE,
          streak: 4,
          activeDays30: 9,
          tracksUsed: ['PRAYER'],
          lastActiveOn: new Date('2026-12-14T00:00:00.000Z'),
        },
      });
      const session = await appSession(user);
      const friendSession = await appSession(friend);

      // Private words: a prayer point (sync), a testimony and a request (circle).
      const secrets = {
        point: `Healing for my secret knee ${RUN}`,
        testimony: `Secret testimony words ${RUN}`,
        answered: `Secret answered title ${RUN}`,
        request: `Secret request words ${RUN}`,
      };
      const push = await http()
        .post('/v1/sync/push')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({
          changes: [
            {
              type: 'prayerPoint',
              op: 'upsert',
              data: {
                id: `${RUN}-point`.slice(0, 64),
                text: secrets.point,
                verses: [],
                updatedAt: new Date(Date.now() - 60_000).toISOString(),
              },
            },
          ],
        })
        .expect(200);
      expect(
        (push.body as { data: { rejected: unknown[] } }).data.rejected,
      ).toEqual([]);
      const circle = dataOf<Circle>(
        await http()
          .post('/v1/circles')
          .set('Authorization', `Bearer ${session.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({ name: 'E2E admin detail', type: 'group', challenge: null })
          .expect(201),
      );
      await prisma.circleMember.create({
        data: { circleId: circle.id, userId: friend.id, role: CircleRole.DOER },
      });
      await http()
        .post(`/v1/circles/${circle.id}/testimonies`)
        .set('Authorization', `Bearer ${session.accessToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({ answered: secrets.answered, text: secrets.testimony })
        .expect(201);
      await http()
        .post(`/v1/circles/${circle.id}/requests`)
        .set('Authorization', `Bearer ${friendSession.accessToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({ text: secrets.request })
        .expect(201);
      await http()
        .post(`/v1/circles/${circle.id}/requests`)
        .set('Authorization', `Bearer ${session.accessToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({ text: secrets.request })
        .expect(201);

      const res = await admin(token).get(`/users/${user.id}`).expect(200);
      const detail = dataOf<AdminUserDetail>(res);
      expect(detail.user).toMatchObject({
        id: user.id,
        name: 'Private Person',
        email: user.email,
        emailVerified: false,
        suspendedAt: null,
        staffRole: null,
        timezone: 'Africa/Lagos',
        totpEnabled: false,
      });
      expect(detail.signInMethods).toEqual(['password', 'google']);
      expect(detail.identities).toEqual([
        {
          provider: 'google',
          email: user.email,
          linkedAt: expect.any(String) as string,
        },
      ]);
      expect(detail.suspension).toBeNull();
      expect(detail.engagement).toMatchObject({
        segment: 'ACTIVE',
        streak: 4,
        activeDays30: 9,
        tracksUsed: ['PRAYER'],
        lastActiveOn: '2026-12-14',
      });
      expect(detail.counts).toMatchObject({
        circles: 1,
        ownedCircles: 1,
        sessions: { app: 1, staff: 0 },
        testimonies: 1,
        requests: 1,
      });
      expect(detail.circles).toEqual([
        expect.objectContaining({
          id: circle.id,
          name: 'E2E admin detail',
          badge: 'owner',
          memberCount: 2,
          closedAt: null,
        }),
      ]);

      // Nothing private and no secrets anywhere in the answer.
      const raw = JSON.stringify(res.body);
      for (const text of Object.values(secrets))
        expect(raw).not.toContain(text);
      expect(raw).not.toMatch(/\$2[aby]\$/); // a bcrypt hash
      expect(raw).not.toMatch(/passwordHash|totpSecret|dekWrapped|refresh/i);
      expect(raw).not.toContain(session.accessToken);

      // The view is audited.
      const views = await auditRows('user.view', user.id);
      expect(views).toHaveLength(1);
      expect(views[0]).toMatchObject({
        actorId: support.id,
        targetType: 'user',
      });

      // Unknown and malformed ids: 404, no view row.
      expectError(
        await admin(token).get(`/users/${randomUUID()}`),
        404,
        'USER_NOT_FOUND',
      );
      expectError(await admin(token).get('/users/nope'), 404, 'USER_NOT_FOUND');
      expect(await auditRows('user.view', 'nope')).toHaveLength(0);

      // A suspended user's detail says who and why.
      const moderator = await newStaff(StaffRole.MODERATOR, 'Mod Name');
      await admin(await staffToken(moderator.email))
        .post(`/users/${user.id}/suspend`, { reason: 'why we did it' })
        .expect(200);
      const after = dataOf<AdminUserDetail>(
        await admin(token).get(`/users/${user.id}`).expect(200),
      );
      expect(after.suspension).toEqual({
        at: expect.any(String) as string,
        by: { id: moderator.id, name: 'Mod Name' },
        reason: 'why we did it',
      });
      expect(after.counts.sessions).toEqual({ app: 0, staff: 0 });
    });

    it('sign out everywhere ends app and staff sessions; staff accounts need a super admin', async () => {
      const support = await newStaff(StaffRole.SUPPORT);
      const superAdmin = await newStaff(StaffRole.SUPER_ADMIN);
      const staffTarget = await newStaff(StaffRole.MODERATOR);
      const token = await staffToken(support.email);
      const user = await newUser();
      const a = await appSession(user);
      await appSession(user);

      const res = await admin(token)
        .post(`/users/${user.id}/sign-out-all`)
        .expect(200);
      expect(dataOf(res)).toEqual({ sessionsEnded: 2 });
      expectError(await appGet('/me', a.accessToken), 401, 'SESSION_EXPIRED');
      // Not a suspension: refresh is an ordinary ended session, sign-in works.
      expectError(await refresh(a.refreshToken), 401, 'SESSION_EXPIRED');
      await emailSignIn(user.email).expect(200);
      const [row] = await auditRows('user.sign-out-all', user.id);
      expect(row.meta).toMatchObject({ sessionsEnded: 2 });

      const targetToken = await staffToken(staffTarget.email);
      expectError(
        await admin(token).post(`/users/${staffTarget.id}/sign-out-all`),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      await admin(await staffToken(superAdmin.email))
        .post(`/users/${staffTarget.id}/sign-out-all`)
        .expect(200);
      expectError(await admin(targetToken).get('/me'), 401, 'SESSION_EXPIRED');
    });

    it('staff roles: super admins only, never yourself, and at least one super admin stays', async () => {
      await noSuperAdmins();
      const one = await newStaff(StaffRole.SUPER_ADMIN, 'One');
      const two = await newStaff(StaffRole.SUPER_ADMIN, 'Two');
      const moderator = await newStaff(StaffRole.MODERATOR);
      const user = await newUser();
      const oneToken = await staffToken(one.email);
      const twoToken = await staffToken(two.email);
      const modToken = await staffToken(moderator.email);

      // Moderators can't change roles (super admins only, default deny).
      expectError(
        await admin(modToken).patch(`/users/${user.id}/staff-role`, {
          role: 'SUPPORT',
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      // Give, change, remove.
      const given = await admin(oneToken)
        .patch(`/users/${user.id}/staff-role`, { role: 'SUPPORT' })
        .expect(200);
      // No two-factor yet: a one-time setup code for the super admin to hand over.
      const givenBody = dataOf<{ setupCode: string }>(given);
      expect(givenBody).toEqual({
        id: user.id,
        staffRole: 'SUPPORT',
        previousRole: null,
        setupCode: expect.stringMatching(
          /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/,
        ) as unknown,
        setupCodeExpiresAt: expect.any(String) as unknown,
      });
      // Their first staff sign-in needs it to turn two-factor on.
      const setupStep = dataOf<AdminSignInStep>(
        await staffPasswordStep(user.email).expect(200),
      );
      if (setupStep.step !== 'totp-setup') throw new Error('expected setup');
      now = new Date(now.getTime() + 30_000);
      const firstCode = totp(base32Decode(setupStep.secret), now.getTime());
      const totpWith = (setupCode?: string) =>
        http()
          .post('/v1/admin/auth/totp')
          .set('X-Forwarded-For', nextIp())
          .send({ ticket: setupStep.ticket, code: firstCode, setupCode });
      expectError(await totpWith(), 401, 'TOTP_SETUP_CODE_INVALID');
      await totpWith(givenBody.setupCode).expect(200);

      await admin(oneToken)
        .patch(`/users/${user.id}/staff-role`, { role: null })
        .expect(200);
      const rows = await auditRows('user.staff-role', user.id);
      expect(rows.map((r) => r.meta)).toEqual([
        { from: null, to: 'SUPPORT', setupCodeIssued: true },
        { from: 'SUPPORT', to: null, setupCodeIssued: false },
      ]);
      expect(JSON.stringify(rows)).not.toContain(givenBody.setupCode);
      expectError(
        await admin(oneToken).patch(`/users/${user.id}/staff-role`, {
          role: 'BOSS',
        }),
        400,
        'VALIDATION_FAILED',
      );

      // Never yourself.
      expectError(
        await admin(oneToken).patch(`/users/${one.id}/staff-role`, {
          role: 'MODERATOR',
        }),
        403,
        'STAFF_SELF_ACTION',
      );

      // Two super admins demoting each other at once: exactly one wins, one stays.
      const [r1, r2] = await Promise.all([
        admin(oneToken).patch(`/users/${two.id}/staff-role`, {
          role: 'MODERATOR',
        }),
        admin(twoToken).patch(`/users/${one.id}/staff-role`, {
          role: 'MODERATOR',
        }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 403]);
      const supers = await prisma.user.count({
        where: { staffRole: StaffRole.SUPER_ADMIN, suspendedAt: null },
      });
      expect(supers).toBe(1);
      const loser = r1.status === 403 ? r1 : r2;
      expect(['STAFF_ROLE_REQUIRED', 'LAST_SUPER_ADMIN']).toContain(
        errorOf(loser).code,
      );
    });

    it('the last active super admin is protected (the check under the staff lock)', async () => {
      await noSuperAdmins();
      const sole = await newStaff(StaffRole.SUPER_ADMIN, 'Sole');
      await expect(
        prisma.$transaction((tx) => assertNotLastSuperAdmin(tx, sole.id)),
      ).rejects.toMatchObject({ error: { code: 'LAST_SUPER_ADMIN' } });
      // A suspended super admin doesn't count as one.
      const other = await newStaff(StaffRole.SUPER_ADMIN, 'Other');
      await prisma.user.update({
        where: { id: other.id },
        data: { suspendedAt: new Date() },
      });
      await expect(
        prisma.$transaction((tx) => assertNotLastSuperAdmin(tx, sole.id)),
      ).rejects.toMatchObject({ error: { code: 'LAST_SUPER_ADMIN' } });
      await prisma.user.update({
        where: { id: other.id },
        data: { suspendedAt: null },
      });
      await expect(
        prisma.$transaction((tx) => assertNotLastSuperAdmin(tx, sole.id)),
      ).resolves.toBeUndefined();
    });

    it('delete reuses account deletion: circles handed over, rows gone, sessions ended, email sent, audited', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR);
      const superAdmin = await newStaff(StaffRole.SUPER_ADMIN);
      const staffTarget = await newStaff(StaffRole.SUPPORT);
      const token = await staffToken(moderator.email);
      const user = await newUser('Gone Soon');
      const heir = await newUser('Heir Person');
      const session = await appSession(user);
      const circle = dataOf<Circle>(
        await http()
          .post('/v1/circles')
          .set('Authorization', `Bearer ${session.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({ name: 'E2E admin delete', type: 'group', challenge: null })
          .expect(201),
      );
      await prisma.circleMember.create({
        data: { circleId: circle.id, userId: heir.id, role: CircleRole.DOER },
      });

      // Staff accounts need a super admin; nobody deletes themselves; a reason is required.
      expectError(
        await admin(token).delete(`/users/${staffTarget.id}`, { reason: 'x' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await admin(token).delete(`/users/${moderator.id}`, { reason: 'x' }),
        403,
        'STAFF_SELF_ACTION',
      );
      expectError(
        await admin(token).delete(`/users/${user.id}`),
        400,
        'VALIDATION_FAILED',
      );

      await admin(token)
        .delete(`/users/${user.id}`, { reason: 'asked by email' })
        .expect(204);

      expect(
        await prisma.user.findUnique({ where: { id: user.id } }),
      ).toBeNull();
      expect(
        await prisma.circleMember.count({ where: { userId: user.id } }),
      ).toBe(0);
      expect(
        await prisma.circleMember.findFirst({
          where: { circleId: circle.id, userId: heir.id },
          select: { badge: true },
        }),
      ).toEqual({ badge: CircleBadge.OWNER });
      expect((await inbox(heir.id)).map((i) => i.title)).toContain(
        'You now look after E2E admin delete',
      );
      expectError(
        await appGet('/me', session.accessToken),
        401,
        'SESSION_EXPIRED',
      );
      expect(await liveSessionIds(user.id)).toHaveLength(0);
      expect(mail.send).toHaveBeenCalledWith('account-deleted', user.email, {
        name: 'Gone Soon',
      });

      // The row survives without the user id (backend.md §16), with the reason.
      const deletions = await prisma.auditLog.findMany({
        where: { action: 'user.delete', actorId: moderator.id },
      });
      expect(deletions).toHaveLength(1);
      expect(deletions[0]).toMatchObject({
        targetType: 'user',
        targetId: null,
      });
      expect(deletions[0].meta).toMatchObject({ reason: 'asked by email' });

      // Gone now.
      expectError(
        await admin(token).delete(`/users/${user.id}`, { reason: 'x' }),
        404,
        'USER_NOT_FOUND',
      );
      // A super admin may delete a staff account.
      await admin(await staffToken(superAdmin.email))
        .delete(`/users/${staffTarget.id}`, { reason: 'left' })
        .expect(204);
      expect(
        await prisma.user.findUnique({ where: { id: staffTarget.id } }),
      ).toBeNull();
    });

    it('a refused deletion revokes nothing; a deletion removes the reports about the person', async () => {
      const apple = app.get<FakeApple>(AppleAuthService);
      const moderator = await newStaff(StaffRole.MODERATOR);
      const superAdmin = await newStaff(StaffRole.SUPER_ADMIN);
      const token = await staffToken(moderator.email);

      // A staff account with Sign in with Apple: a moderator may not delete it.
      const staffTarget = await newStaff(StaffRole.SUPPORT);
      const sealed = await crypto.encryptFor(
        staffTarget.id,
        'apple-refresh-token',
        APPLE_REFRESH_TOKEN_CONTEXT,
      );
      await prisma.authIdentity.create({
        data: {
          userId: staffTarget.id,
          provider: AuthProvider.APPLE,
          providerUserId: `apple-${randomUUID()}`,
          appleRefreshTokenEnc: Uint8Array.from(sealed),
        },
      });
      apple.revokeRefreshToken.mockClear();
      expectError(
        await admin(token).delete(`/users/${staffTarget.id}`, { reason: 'x' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      // Refused before step 1: Apple was never called, the account is untouched.
      expect(apple.revokeRefreshToken).not.toHaveBeenCalled();
      expect(
        await prisma.authIdentity.count({ where: { userId: staffTarget.id } }),
      ).toBe(1);
      expect(await auditRows('user.delete', staffTarget.id)).toHaveLength(0);
      // A super admin may: then Apple is revoked as in 2.7.
      await admin(await staffToken(superAdmin.email))
        .delete(`/users/${staffTarget.id}`, { reason: 'left' })
        .expect(204);
      expect(apple.revokeRefreshToken).toHaveBeenCalledTimes(1);

      // Reports about a person go with their account; reports they made cascade.
      const reported = await newUser('Reported Person');
      const reporter = await newUser('Reporter Person');
      const other = await newUser('Other Person');
      await prisma.report.createMany({
        data: [
          {
            reporterId: reporter.id,
            targetType: ReportTarget.USER,
            targetId: reported.id,
            reason: 'abuse',
          },
          {
            reporterId: reported.id,
            targetType: ReportTarget.USER,
            targetId: other.id,
            reason: 'spam',
          },
          {
            reporterId: reporter.id,
            targetType: ReportTarget.USER,
            targetId: other.id,
            reason: 'spam',
          },
        ],
      });
      await admin(token)
        .delete(`/users/${reported.id}`, { reason: 'abuse confirmed' })
        .expect(204);
      expect(
        await prisma.report.count({
          where: { targetType: ReportTarget.USER, targetId: reported.id },
        }),
      ).toBe(0);
      expect(
        await prisma.report.count({ where: { reporterId: reported.id } }),
      ).toBe(0);
      // Someone else's report about someone else stays.
      expect(
        await prisma.report.count({
          where: { reporterId: reporter.id, targetId: other.id },
        }),
      ).toBe(1);
    });
  });

  // ─── Circles ────────────────────────────────────────────────

  describe('circles', () => {
    /** A circle: owner, an admin, a member, each signed in. */
    async function circleWithMembers(name: string) {
      const owner = await newUser('Owner Olu');
      const adminMember = await newUser('Admin Ada');
      const member = await newUser('Member Mo');
      const ownerSession = await appSession(owner);
      const circle = dataOf<Circle>(
        await http()
          .post('/v1/circles')
          .set('Authorization', `Bearer ${ownerSession.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({ name, type: 'group', challenge: null })
          .expect(201),
      );
      const t0 = Date.now();
      await prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: adminMember.id,
          role: CircleRole.DOER,
          badge: CircleBadge.ADMIN,
          joinedAt: new Date(t0 + 1000),
        },
      });
      await prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: member.id,
          role: CircleRole.SUPPORTER,
          joinedAt: new Date(t0 + 2000),
        },
      });
      return {
        circle,
        owner,
        adminMember,
        member,
        ownerSession,
        memberSession: await appSession(member),
      };
    }

    const liveCode = async (circleId: string) =>
      (
        await prisma.circleInvite.findFirst({
          where: { circleId, revokedAt: null },
        })
      )?.code ?? null;

    it('search and detail: members with roles, counts, no testimony or request text; audited view', async () => {
      const support = await newStaff(StaffRole.SUPPORT);
      const token = await staffToken(support.email);
      const name = `E2E admin search ${counter}`;
      const { circle, owner, adminMember, member, ownerSession } =
        await circleWithMembers(name);
      const secret = `Circle secret testimony ${RUN}`;
      await http()
        .post(`/v1/circles/${circle.id}/testimonies`)
        .set('Authorization', `Bearer ${ownerSession.accessToken}`)
        .set('Idempotency-Key', randomUUID())
        .send({ answered: 'A title', text: secret })
        .expect(201);

      const byName = dataOf<AdminPage<AdminCircleListItem>>(
        await admin(token)
          .get(`/circles?q=${encodeURIComponent(name.toUpperCase())}`)
          .expect(200),
      );
      expect(byName.items).toEqual([
        {
          id: circle.id,
          name,
          type: 'group',
          memberCount: 3,
          maxMembers: 12,
          owner: { id: owner.id, name: 'Owner Olu' },
          createdAt: expect.any(String) as string,
          closedAt: null,
        },
      ]);
      const code = (await liveCode(circle.id))!;
      const byCode = dataOf<AdminPage<AdminCircleListItem>>(
        await admin(token)
          .get(`/circles?q=${code.replace('LAMBA-', '').toLowerCase()}`)
          .expect(200),
      );
      expect(byCode.items.map((c) => c.id)).toContain(circle.id);

      const res = await admin(token).get(`/circles/${circle.id}`).expect(200);
      const detail = dataOf<AdminCircleDetail>(res);
      expect(detail).toMatchObject({
        id: circle.id,
        name,
        closedAt: null,
        challenge: null,
        invite: { code },
        counts: { members: 3, formerMembers: 0, testimonies: 1, requests: 0 },
      });
      expect(detail.members.map((m) => [m.userId, m.badge, m.role])).toEqual([
        [owner.id, 'owner', 'doer'],
        [adminMember.id, 'admin', 'doer'],
        [member.id, null, 'supporter'],
      ]);
      expect(JSON.stringify(res.body)).not.toContain(secret);
      expect(await auditRows('circle.view', circle.id)).toHaveLength(1);
      expectError(
        await admin(token).get(`/circles/${randomUUID()}`),
        404,
        'CIRCLE_NOT_FOUND',
      );
      // Support reads but doesn't change circles.
      expectError(
        await admin(token).post(`/circles/${circle.id}/close`, { reason: 'x' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
    });

    it('transfer ownership to a current member; the new owner is told', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR);
      const token = await staffToken(moderator.email);
      const { circle, owner, member } =
        await circleWithMembers('E2E admin transfer');
      const outsider = await newUser();

      expectError(
        await admin(token).post(`/circles/${circle.id}/transfer`, {
          userId: outsider.id,
        }),
        404,
        'MEMBER_NOT_FOUND',
      );
      const res = await admin(token)
        .post(`/circles/${circle.id}/transfer`, { userId: member.id })
        .expect(200);
      expect(dataOf(res)).toEqual({
        id: circle.id,
        ownerId: member.id,
        previousOwnerId: owner.id,
        changed: true,
      });
      const badges = await prisma.circleMember.findMany({
        where: { circleId: circle.id, leftAt: null },
        select: { userId: true, badge: true },
      });
      expect(badges).toEqual(
        expect.arrayContaining([
          { userId: owner.id, badge: null },
          { userId: member.id, badge: CircleBadge.OWNER },
        ]),
      );
      const told = (await inbox(member.id)).find((i) =>
        i.title.startsWith('You now look after'),
      );
      expect(told?.body).toBe(
        'The Lamba team made you the owner. You can invite people and change the challenge.',
      );
      // The old owner is told too, without the reason (Phase 5 review).
      const oldOwnerItems = (await inbox(owner.id)).filter((i) =>
        i.title.endsWith('has a new owner'),
      );
      expect(oldOwnerItems).toHaveLength(1);
      expect(oldOwnerItems[0]).toMatchObject({
        title: 'E2E admin transfer has a new owner',
        href: `/circles/${circle.id}`,
      });
      expect(oldOwnerItems[0].body).toMatch(
        /^The Lamba team made .+ the owner\. You're still in the circle\.$/,
      );
      expect(
        await prisma.pushOutbox.count({
          where: { userId: owner.id, kind: 'circleOwnerChanged' },
        }),
      ).toBe(1);
      const [row] = await auditRows('circle.transfer', circle.id);
      expect(row.meta).toMatchObject({ to: member.id, from: owner.id });

      // Again: nothing changes, nobody is told again.
      const again = await admin(token)
        .post(`/circles/${circle.id}/transfer`, { userId: member.id })
        .expect(200);
      expect(dataOf(again)).toMatchObject({ changed: false });
      expect(
        (await inbox(member.id)).filter((i) =>
          i.title.startsWith('You now look after'),
        ),
      ).toHaveLength(1);
      expect(
        (await inbox(owner.id)).filter((i) =>
          i.title.endsWith('has a new owner'),
        ),
      ).toHaveLength(1);
    });

    it('remove members: the removal path with the invite renewed; removing the owner hands the circle over', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR);
      const token = await staffToken(moderator.email);
      const { circle, owner, adminMember, member, memberSession } =
        await circleWithMembers('E2E admin remove');
      const oldCode = (await liveCode(circle.id))!;

      const res = await admin(token)
        .delete(`/circles/${circle.id}/members/${member.id}`)
        .expect(200);
      expect(dataOf(res)).toEqual({
        circleId: circle.id,
        userId: member.id,
        wasOwner: false,
        newOwnerId: null,
        circleDeleted: false,
      });
      expectError(
        await appGet(`/circles/${circle.id}`, memberSession.accessToken),
        404,
        'CIRCLE_NOT_FOUND',
      );
      expect((await inbox(member.id)).map((i) => i.title)).toContain(
        'You’re no longer in E2E admin remove',
      );
      // The code they knew is dead; a new one is live.
      const newCode = await liveCode(circle.id);
      expect(newCode).not.toBeNull();
      expect(newCode).not.toBe(oldCode);
      expectError(
        await appGet(`/invites/${oldCode}`, memberSession.accessToken),
        404,
        'INVITE_INVALID',
      );
      expect(
        (await auditRows('circle.remove-member', circle.id))[0].meta,
      ).toMatchObject({ userId: member.id, wasOwner: false });

      expectError(
        await admin(token).delete(`/circles/${circle.id}/members/${member.id}`),
        404,
        'MEMBER_NOT_FOUND',
      );

      // The owner: handed to the oldest admin, who is told.
      const removedOwner = await admin(token)
        .delete(`/circles/${circle.id}/members/${owner.id}`)
        .expect(200);
      expect(dataOf(removedOwner)).toMatchObject({
        wasOwner: true,
        newOwnerId: adminMember.id,
        circleDeleted: false,
      });
      expect(
        await prisma.circleMember.findFirst({
          where: { circleId: circle.id, userId: adminMember.id },
          select: { badge: true },
        }),
      ).toEqual({ badge: CircleBadge.OWNER });
      expect((await inbox(adminMember.id)).map((i) => i.title)).toContain(
        'You now look after E2E admin remove',
      );
      expect((await inbox(owner.id)).map((i) => i.title)).toContain(
        'You’re no longer in E2E admin remove',
      );
      expect(await liveCode(circle.id)).not.toBe(newCode);
    });

    it('close: members told, 404 to them, code revoked, reason kept for staff; no second close', async () => {
      const moderator = await newStaff(StaffRole.MODERATOR, 'Closer');
      const token = await staffToken(moderator.email);
      const {
        circle,
        owner,
        adminMember,
        member,
        ownerSession,
        memberSession,
      } = await circleWithMembers('E2E admin close');
      const code = (await liveCode(circle.id))!;
      const reason = `Abusive circle ${RUN}`;

      const res = await admin(token)
        .post(`/circles/${circle.id}/close`, { reason })
        .expect(200);
      expect(dataOf(res)).toMatchObject({
        id: circle.id,
        membersNotified: 3,
      });

      for (const u of [owner, adminMember, member]) {
        const item = (await inbox(u.id)).find(
          (i) => i.title === 'E2E admin close was closed',
        );
        expect(item?.body).toBe(
          'The Lamba team closed this circle. Your own streak and history are safe.',
        );
        expect(item?.body).not.toContain(reason);
      }
      expectError(
        await appGet(`/circles/${circle.id}`, ownerSession.accessToken),
        404,
        'CIRCLE_NOT_FOUND',
      );
      const list = dataOf<Circle[]>(
        await appGet('/circles', memberSession.accessToken).expect(200),
      );
      expect(list.map((c) => c.id)).not.toContain(circle.id);
      expectError(
        await appGet(`/invites/${code}`, memberSession.accessToken),
        404,
        'INVITE_INVALID',
      );
      expect(await liveCode(circle.id)).toBeNull();

      const detail = dataOf<AdminCircleDetail>(
        await admin(token).get(`/circles/${circle.id}`).expect(200),
      );
      expect(detail).toMatchObject({
        closedAt: expect.any(String) as string,
        closedReason: reason,
        closedBy: { id: moderator.id, name: 'Closer' },
        invite: null,
      });
      const [row] = await auditRows('circle.close', circle.id);
      expect(row).toMatchObject({
        actorId: moderator.id,
        targetType: 'circle',
      });
      expect(row.meta).toMatchObject({ reason, membersNotified: 3 });

      expectError(
        await admin(token).post(`/circles/${circle.id}/close`, { reason }),
        409,
        'CIRCLE_CLOSED',
      );
      expectError(
        await admin(token).post(`/circles/${circle.id}/transfer`, {
          userId: member.id,
        }),
        409,
        'CIRCLE_CLOSED',
      );
      expectError(
        await admin(token).delete(`/circles/${circle.id}/members/${member.id}`),
        409,
        'CIRCLE_CLOSED',
      );
      const closedOnly = dataOf<AdminPage<AdminCircleListItem>>(
        await admin(token)
          .get(`/circles?q=E2E admin close&closed=true`)
          .expect(200),
      );
      expect(closedOnly.items.map((c) => c.id)).toContain(circle.id);
    });
  });

  it('sessions helper: suspension markers expire with the refresh token', async () => {
    const user = await newUser();
    await appSession(user);
    const [sid] = await liveSessionIds(user.id);
    await sessions.revokeAllForSuspension(user.id);
    const ttl = await redis.client.ttl(`session-suspended:${sid}`);
    expect(ttl).toBeGreaterThan(29 * 24 * 3600);
    expect(await sessions.suspendedSessionUser(sid)).toBe(user.id);
  });
});

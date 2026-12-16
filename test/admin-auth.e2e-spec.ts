import {
  Controller,
  Get,
  HttpCode,
  INestApplication,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import type { AppRequest } from '../src/common/types/request.types';
import { hashPassword } from '../src/common/utils/password';
import { ActorType, StaffRole } from '../src/generated/prisma/enums';
import { ADMIN_CLOCK } from '../src/modules/admin/admin.clock';
import { AdminModule } from '../src/modules/admin/admin.module';
import { Audit, AuditView } from '../src/modules/admin/audit/audit.decorators';
import { AuditService } from '../src/modules/admin/audit/audit.service';
import { TOTP_SECRET_CONTEXT } from '../src/modules/admin/auth/admin-auth.constants';
import { hashStaffSetupCode } from '../src/modules/admin/auth/setup-code';
import { base32Decode, totp } from '../src/modules/admin/auth/totp';
import { Staff } from '../src/modules/admin/guards/staff.decorator';
import {
  createStaff,
  CreateStaffError,
} from '../src/modules/admin/staff/create-staff';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type {
  AdminMe,
  AdminSession,
  AdminSignInStep,
} from '../src/types/admin.types';
import type { AuthResult } from '../src/types/auth.types';

/**
 * Block 5.2: staff sign-in with two-factor, 12-hour staff sessions kept
 * apart from the app's, the @Staff role guard (default deny, role read on
 * every request), the audit log and the admin:create script.
 */

/** Staff routes that only exist in this test. */
@Controller('admin/test-e2e')
class AdminTestController {
  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  /** No @Staff at all: super admins only (default deny). */
  @Get('undecorated')
  undecorated(): { ok: true } {
    return { ok: true };
  }

  @Get('moderation')
  @Staff('MODERATOR')
  moderation(): { ok: true } {
    return { ok: true };
  }

  @Get('users/:id')
  @Staff('SUPPORT', 'MODERATOR')
  @AuditView('user')
  userDetail(@Param('id') id: string): { id: string } {
    return { id };
  }

  /** A write, audited by the interceptor; the body holds text that must not be copied. */
  @Post('circles/:id/close')
  @Staff('MODERATOR')
  @Audit('circle.close', { type: 'circle' })
  @HttpCode(200)
  close(@Param('id') id: string): { id: string } {
    return { id };
  }

  /** A write without @Audit: default action name. */
  @Post('things')
  @Staff('MODERATOR')
  thing(): { ok: true } {
    return { ok: true };
  }

  /** A write that records its own row inside its transaction. */
  @Post('in-tx/:id')
  @Staff('MODERATOR')
  async inTx(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<{ id: string }> {
    await this.prisma.$transaction(async (tx) => {
      this.audit.summarize(req, { count: 3 });
      await this.audit.recordForRequest(
        req,
        { action: 'thing.bulk', targetType: 'thing', targetId: id },
        tx,
      );
    });
    return { id };
  }

  /** Fails after the guard: nothing is audited. */
  @Post('fails')
  @Staff('MODERATOR')
  fails(): never {
    throw new Error('boom');
  }
}

jest.setTimeout(90_000);

const DOMAIN = '@admin-auth-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const START = new Date('2026-12-15T09:00:00.000Z');
/** The one-time setup code staff made by `newUser` have (typed with spaces, lower case: still fine). */
const SETUP_CODE = 'abcd efgh-ijkl';
type ErrorBody = { error: { code: string; message: string } };

let ipCounter = 0;
const nextIp = () =>
  `10.52.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

describe('Admin: staff access (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  let sessions: SessionService;
  let passwordHash: string;
  let now = START;
  let emailCounter = 0;
  /** Each staff member's TOTP secret, from their setup step. */
  const secrets = new Map<string, Buffer>();

  const http = () => request(app.getHttpServer());
  const tick = (seconds: number) => {
    now = new Date(now.getTime() + seconds * 1000);
  };
  const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  /**
   * A user (optionally staff) straight in the database. Staff get the one-time setup code
   * `SETUP_CODE` (as `admin:create` would print one), valid for a day from START.
   */
  async function newUser(role: StaffRole | null = null) {
    const email = `staff-${Date.now()}-${++emailCounter}${DOMAIN}`;
    const data = newUserData(crypto, {
      email,
      name: 'Ada Staff',
      passwordHash,
    });
    await prisma.user.create({
      data: {
        ...data,
        staffRole: role,
        ...(role && {
          totpSetupCodeHash: hashStaffSetupCode(SETUP_CODE),
          totpSetupCodeExpiresAt: new Date(START.getTime() + 24 * 3600_000),
        }),
      },
    });
    return { id: data.id, email };
  }
  /** Setup codes `createStaff` printed, by email (the rest use SETUP_CODE). */
  const setupCodes = new Map<string, string>();

  const signInStep = (email: string, password = PASSWORD, ip = nextIp()) =>
    http()
      .post('/v1/admin/auth/sign-in')
      .set('X-Forwarded-For', ip)
      .send({ email, password });
  /** The TOTP step; sends the setup code too (ignored once two-factor is on). */
  const totpStep = (
    ticket: string,
    code: string,
    ip = nextIp(),
    setupCode: string | null = SETUP_CODE,
  ) =>
    http()
      .post('/v1/admin/auth/totp')
      .set('X-Forwarded-For', ip)
      .send({ ticket, code, ...(setupCode !== null && { setupCode }) });
  const codeFor = (email: string, at = now) =>
    totp(secrets.get(email)!, at.getTime());

  /** Password, then (setting up two-factor the first time) a code: a staff token. */
  async function signInStaff(email: string): Promise<AdminSession> {
    const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
    if (step.step === 'totp-setup') {
      secrets.set(email, base32Decode(step.secret));
    }
    tick(30); // a fresh step, so earlier sign-ins' codes don't count as replays
    const res = await totpStep(
      step.ticket,
      codeFor(email),
      nextIp(),
      setupCodes.get(email) ?? SETUP_CODE,
    ).expect(200);
    return dataOf<AdminSession>(res);
  }

  const adminGet = (path: string, token: string) =>
    http().get(`/v1/admin${path}`).set('Authorization', `Bearer ${token}`);
  const adminPost = (path: string, token: string, body: object = {}) =>
    http()
      .post(`/v1/admin${path}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const auditRows = (actorId: string) =>
    prisma.auditLog.findMany({
      where: { actorId },
      orderBy: { createdAt: 'asc' },
    });

  const cleanUsers = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { targetId: { in: ids } }] },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule, AdminModule],
      controllers: [AdminTestController],
    })
      .overrideProvider(ADMIN_CLOCK)
      .useValue(() => now)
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
  });

  afterAll(async () => {
    await cleanUsers();
    await redis.client.flushdb();
    await app.close();
  });

  beforeEach(async () => {
    await redis.client.flushdb();
    now = START;
  });

  describe('sign-in with two-factor', () => {
    it('first sign-in sets up TOTP: secret + otpauth URI, confirmed by a code, then a 12-hour staff session', async () => {
      const { id, email } = await newUser(StaffRole.SUPER_ADMIN);

      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      expect(step.step).toBe('totp-setup');
      if (step.step !== 'totp-setup') throw new Error('expected setup');
      expect(step.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(step.expiresIn).toBe(600);
      expect(step.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(step.otpauthUri).toBe(
        `otpauth://totp/Lamba%20Admin:${encodeURIComponent(email)}?secret=${step.secret}&issuer=Lamba+Admin&algorithm=SHA1&digits=6&period=30`,
      );

      // Stored encrypted with the user's key, pending (not on yet).
      const pending = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(pending.totpEnabledAt).toBeNull();
      expect(pending.totpSecretEnc).not.toBeNull();
      expect(
        Buffer.from(pending.totpSecretEnc!).toString('latin1'),
      ).not.toContain(step.secret);
      const stored = await crypto.decryptFor(
        id,
        pending.totpSecretEnc!,
        TOTP_SECRET_CONTEXT,
      );
      expect(Buffer.from(stored, 'base64')).toEqual(base32Decode(step.secret));

      const secret = base32Decode(step.secret);
      const res = await totpStep(
        step.ticket,
        totp(secret, now.getTime()),
      ).expect(200);
      const session = dataOf<AdminSession>(res);
      expect(session.staff).toEqual({
        id,
        name: 'Ada Staff',
        email,
        role: 'SUPER_ADMIN',
      });
      expect(session.expiresIn).toBe(ADMIN_SESSION_TTL_SEC);
      expect(session.expiresAt).toBe(
        new Date(START.getTime() + 12 * 3600_000).toISOString(),
      );
      expect(Object.keys(session).sort()).toEqual(
        ['accessToken', 'expiresAt', 'expiresIn', 'staff'].sort(),
      );

      const enabled = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(enabled.totpEnabledAt).toEqual(START);

      const me = dataOf<AdminMe>(
        await adminGet('/me', session.accessToken).expect(200),
      );
      expect(me).toEqual({
        staff: session.staff,
        totpEnabledAt: START.toISOString(),
        session: { expiresAt: session.expiresAt },
      });

      // The ticket was single use.
      expectError(
        await totpStep(step.ticket, totp(secret, now.getTime())),
        401,
        'ADMIN_SIGN_IN_EXPIRED',
      );

      // Next sign-in asks for a code only, and the same secret still works.
      tick(30);
      const next = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      expect(next).toEqual({
        step: 'totp',
        ticket: expect.any(String) as string,
        expiresIn: 600,
      });
      await totpStep(next.ticket, totp(secret, now.getTime())).expect(200);
    });

    it('setup needs the one-time setup code: missing, wrong or expired is refused and counts toward the lockout; used once', async () => {
      const { id, email } = await newUser(StaffRole.SUPER_ADMIN);
      // Someone with only the password gets a secret, but can't turn two-factor on.
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      if (step.step !== 'totp-setup') throw new Error('expected setup');
      const secret = base32Decode(step.secret);
      const code = () => totp(secret, now.getTime());
      const missing = await totpStep(step.ticket, code(), nextIp(), null);
      expectError(missing, 401, 'TOTP_SETUP_CODE_INVALID');
      expect(errorOf(missing).message).toBe(
        'That setup code isn’t right or has expired. Ask a super admin for a new one.',
      );
      expectError(
        await totpStep(step.ticket, code(), nextIp(), 'AAAA-BBBB-CCCC'),
        401,
        'TOTP_SETUP_CODE_INVALID',
      );
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id } })).totpEnabledAt,
      ).toBeNull();

      // Expired a day after it was made.
      now = new Date(START.getTime() + 24 * 3600_000);
      expectError(
        await totpStep(step.ticket, code()),
        401,
        'TOTP_SETUP_CODE_INVALID',
      );
      now = START;

      // The right one (any case, spaces / dashes ignored) turns it on and is spent.
      await totpStep(step.ticket, code(), nextIp(), 'ABCD-EFGH-IJKL').expect(
        200,
      );
      const on = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(on.totpEnabledAt).toEqual(START);
      expect(on.totpSetupCodeHash).toBeNull();
      expect(on.totpSetupCodeExpiresAt).toBeNull();

      // Wrong setup codes count toward the 5-try TOTP lockout.
      const other = await newUser(StaffRole.MODERATOR);
      const s2 = dataOf<AdminSignInStep>(
        await signInStep(other.email).expect(200),
      );
      if (s2.step !== 'totp-setup') throw new Error('expected setup');
      const c2 = totp(base32Decode(s2.secret), now.getTime());
      for (let i = 0; i < 5; i++) {
        expectError(
          await totpStep(s2.ticket, c2, nextIp(), 'WRONG'),
          401,
          'TOTP_SETUP_CODE_INVALID',
        );
      }
      expectError(await totpStep(s2.ticket, c2), 429, 'TOO_MANY_ATTEMPTS');
    });

    it('a wrong code is refused (and the ticket still works for the right one)', async () => {
      const { email } = await newUser(StaffRole.MODERATOR);
      await signInStaff(email);
      tick(30);
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      const right = codeFor(email);
      const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
      const res = await totpStep(step.ticket, wrong);
      expectError(res, 401, 'TOTP_INVALID');
      expect(errorOf(res).message).toBe(
        'That code isn’t right. Check your authenticator app and try again.',
      );
      expectError(
        await totpStep(step.ticket, '12a456'),
        400,
        'VALIDATION_FAILED',
      );
      await totpStep(step.ticket, right).expect(200);
    });

    it('a code from the setup that was never confirmed does not work, and a new sign-in makes a new secret', async () => {
      const { email } = await newUser(StaffRole.SUPPORT);
      const first = dataOf<AdminSignInStep>(
        await signInStep(email).expect(200),
      );
      const second = dataOf<AdminSignInStep>(
        await signInStep(email).expect(200),
      );
      if (first.step !== 'totp-setup' || second.step !== 'totp-setup') {
        throw new Error('expected setup');
      }
      expect(second.secret).not.toBe(first.secret);
      const oldCode = totp(base32Decode(first.secret), now.getTime());
      const newCode = totp(base32Decode(second.secret), now.getTime());
      if (oldCode !== newCode) {
        expectError(await totpStep(first.ticket, oldCode), 401, 'TOTP_INVALID');
      }
      await totpStep(first.ticket, newCode).expect(200);
    });

    it('a code can’t be used twice, nor an earlier one after a later one', async () => {
      const { email } = await newUser(StaffRole.MODERATOR);
      await signInStaff(email); // uses the code at now

      // Same step again, on a fresh ticket.
      const again = dataOf<AdminSignInStep>(
        await signInStep(email).expect(200),
      );
      const res = await totpStep(again.ticket, codeFor(email));
      expectError(res, 401, 'TOTP_REUSED');

      // The previous step's code is still in the window, but older than the one used.
      const prev = codeFor(email, new Date(now.getTime() - 30_000));
      if (prev !== codeFor(email)) {
        expectError(await totpStep(again.ticket, prev), 401, 'TOTP_REUSED');
      }

      // The next step works.
      tick(30);
      await totpStep(again.ticket, codeFor(email)).expect(200);
    });

    it('two requests with the same code at once: exactly one signs in', async () => {
      const { email } = await newUser(StaffRole.MODERATOR);
      await signInStaff(email);
      tick(30);
      const a = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      const b = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      const code = codeFor(email);
      const results = await Promise.all([
        totpStep(a.ticket, code),
        totpStep(b.ticket, code),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    });

    it('an expired or unknown ticket is refused', async () => {
      const { email } = await newUser(StaffRole.MODERATOR);
      await signInStaff(email);
      expectError(
        await totpStep('not-a-ticket', '123456'),
        401,
        'ADMIN_SIGN_IN_EXPIRED',
      );
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      const keys = await redis.client.keys('lamba:admin-sign-in:*');
      expect(keys).toHaveLength(1);
      expect(
        await redis.client.ttl(keys[0].slice('lamba:'.length)),
      ).toBeLessThanOrEqual(600);
      await redis.client.del(keys[0].slice('lamba:'.length));
      tick(30);
      expectError(
        await totpStep(step.ticket, codeFor(email)),
        401,
        'ADMIN_SIGN_IN_EXPIRED',
      );
    });
  });

  describe('no enumeration, lockout and limits', () => {
    it('a user who isn’t staff gets exactly the wrong-password answer, and no ticket', async () => {
      const { email } = await newUser(null);
      const notStaff = await signInStep(email);
      const wrongPassword = await signInStep(email, 'not the password 1');
      const unknown = await signInStep(`nobody${DOMAIN}`);
      for (const res of [notStaff, wrongPassword, unknown]) {
        expectError(res, 401, 'WRONG_CREDENTIALS');
        expect(res.body).toEqual(notStaff.body);
      }
      expect(errorOf(notStaff).message).toBe('Wrong email or password');
      expect(await redis.client.keys('lamba:admin-sign-in:*')).toEqual([]);
    });

    it('5 wrong passwords from one IP → 15-minute pause, even with the right password', async () => {
      const { email } = await newUser(StaffRole.SUPER_ADMIN);
      const ip = nextIp();
      for (let i = 0; i < 5; i++) {
        expectError(
          await signInStep(email, 'wrong password 123', ip),
          401,
          'WRONG_CREDENTIALS',
        );
      }
      expectError(
        await signInStep(email, PASSWORD, ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      // Another IP isn't locked out.
      await signInStep(email, PASSWORD, nextIp()).expect(200);
    });

    it('a non-staff user’s right password still counts toward the lockout', async () => {
      const { email } = await newUser(null);
      const ip = nextIp();
      for (let i = 0; i < 5; i++) {
        expectError(
          await signInStep(email, PASSWORD, ip),
          401,
          'WRONG_CREDENTIALS',
        );
      }
      expectError(
        await signInStep(email, PASSWORD, ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
    });

    it('5 wrong codes → 15-minute pause, even with the right code', async () => {
      const { email } = await newUser(StaffRole.MODERATOR);
      await signInStaff(email);
      tick(30);
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      const right = codeFor(email);
      const wrong = String((Number(right) + 7) % 1_000_000).padStart(6, '0');
      for (let i = 0; i < 5; i++) {
        expectError(await totpStep(step.ticket, wrong), 401, 'TOTP_INVALID');
      }
      expectError(await totpStep(step.ticket, right), 429, 'TOO_MANY_ATTEMPTS');
      // A new ticket doesn't reset it: the pause is per staff member.
      const fresh = dataOf<AdminSignInStep>(
        await signInStep(email).expect(200),
      );
      expectError(
        await totpStep(fresh.ticket, right),
        429,
        'TOO_MANY_ATTEMPTS',
      );
    });

    it('sign-in is rate limited per IP', async () => {
      const ip = nextIp();
      const results: number[] = [];
      for (let i = 0; i < 21; i++) {
        results.push(
          (
            await http()
              .post('/v1/admin/auth/totp')
              .set('X-Forwarded-For', ip)
              .send({ ticket: 'x', code: '123456' })
          ).status,
        );
      }
      expect(results.slice(0, 20).every((s) => s === 401)).toBe(true);
      expect(results[20]).toBe(429);
    });
  });

  describe('staff sessions are separate from app sessions', () => {
    it('an app token is refused on /admin/*, a staff token on app routes', async () => {
      const { email } = await newUser(StaffRole.SUPER_ADMIN);
      // Staff are normal users: they can sign in to the app too.
      const appSignIn = await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .send({ email, password: PASSWORD })
        .expect(200);
      const appToken = dataOf<AuthResult>(appSignIn).accessToken;
      const staff = await signInStaff(email);

      expectError(await adminGet('/me', appToken), 401, 'UNAUTHORIZED');
      expectError(
        await adminGet('/test-e2e/undecorated', appToken),
        401,
        'UNAUTHORIZED',
      );
      expectError(
        await http()
          .get('/v1/ADMIN/me')
          .set('Authorization', `Bearer ${appToken}`),
        401,
        'UNAUTHORIZED',
      );
      expectError(
        await http()
          .get('/v1/me')
          .set('Authorization', `Bearer ${staff.accessToken}`),
        401,
        'UNAUTHORIZED',
      );
      // No token at all.
      expectError(await http().get('/v1/admin/me'), 401, 'UNAUTHORIZED');

      // Both work where they belong.
      await adminGet('/me', staff.accessToken).expect(200);
      await http()
        .get('/v1/me')
        .set('Authorization', `Bearer ${appToken}`)
        .expect(200);
    });

    it('a staff session ends 12 hours after sign-in (pinned clock), never extended', async () => {
      const { email } = await newUser(StaffRole.SUPPORT);
      const staff = await signInStaff(email);
      const signedInAt = now;

      tick(11 * 3600);
      await adminGet('/me', staff.accessToken).expect(200);
      now = new Date(signedInAt.getTime() + 12 * 3600_000 - 1000);
      await adminGet('/me', staff.accessToken).expect(200);
      now = new Date(signedInAt.getTime() + 12 * 3600_000);
      expectError(
        await adminGet('/me', staff.accessToken),
        401,
        'SESSION_EXPIRED',
      );

      // Redis holds it for at most 12 hours too, and the record wasn't slid.
      const [, sid] = /"sid":"([^"]+)"/.exec(
        Buffer.from(staff.accessToken.split('.')[1], 'base64url').toString(),
      )!;
      const record = await sessions.get(sid);
      expect(record).toMatchObject({
        kind: 'admin',
        expiresAt: staff.expiresAt,
        lastSeenAt: new Date(signedInAt).toISOString(),
      });
      expect(await redis.client.ttl(`session:${sid}`)).toBeLessThanOrEqual(
        ADMIN_SESSION_TTL_SEC,
      );
    });

    it('a staff token whose session record isn’t a staff session is refused', async () => {
      const { id } = await newUser(StaffRole.SUPER_ADMIN);
      // An app session signed as if it were a staff one.
      const { sessionId } = await sessions.create(id);
      const { accessToken } = await app
        .get(AccessTokenService)
        .sign({ userId: id, sessionId }, now, 'admin');
      expectError(await adminGet('/me', accessToken), 401, 'SESSION_EXPIRED');
    });

    it('sign-out ends the staff session at once; signing out everywhere ends it too', async () => {
      const { id, email } = await newUser(StaffRole.MODERATOR);
      const a = await signInStaff(email);
      await adminPost('/auth/sign-out', a.accessToken).expect(204);
      expectError(await adminGet('/me', a.accessToken), 401, 'SESSION_EXPIRED');

      const b = await signInStaff(email);
      await sessions.revokeAll(id); // password reset, delete account, 5.4's sign-out-all
      expectError(await adminGet('/me', b.accessToken), 401, 'SESSION_EXPIRED');
    });
  });

  describe('@Staff role guard', () => {
    it('allows the listed roles and super admins; the rest get 403', async () => {
      const roles = [
        StaffRole.SUPER_ADMIN,
        StaffRole.MODERATOR,
        StaffRole.CONTENT_EDITOR,
        StaffRole.SUPPORT,
      ];
      const results: Record<string, number[]> = {};
      for (const role of roles) {
        const { email } = await newUser(role);
        const { accessToken } = await signInStaff(email);
        results[role] = [
          (await adminGet('/test-e2e/undecorated', accessToken)).status,
          (await adminGet('/test-e2e/moderation', accessToken)).status,
          (await adminGet('/me', accessToken)).status,
        ];
      }
      expect(results).toEqual({
        SUPER_ADMIN: [200, 200, 200],
        MODERATOR: [403, 200, 200],
        CONTENT_EDITOR: [403, 403, 200],
        SUPPORT: [403, 403, 200],
      });
    });

    it('a demotion takes effect on the next request; removal ends the session', async () => {
      const { id, email } = await newUser(StaffRole.MODERATOR);
      const { accessToken } = await signInStaff(email);
      await adminGet('/test-e2e/moderation', accessToken).expect(200);

      await prisma.user.update({
        where: { id },
        data: { staffRole: StaffRole.SUPPORT },
      });
      const denied = await adminGet('/test-e2e/moderation', accessToken);
      expectError(denied, 403, 'STAFF_ROLE_REQUIRED');
      const me = dataOf<AdminMe>(
        await adminGet('/me', accessToken).expect(200),
      );
      expect(me.staff.role).toBe('SUPPORT');

      await prisma.user.update({ where: { id }, data: { staffRole: null } });
      expectError(await adminGet('/me', accessToken), 403, 'NOT_STAFF');
      // The session is gone, even if they are made staff again.
      await prisma.user.update({
        where: { id },
        data: { staffRole: StaffRole.MODERATOR },
      });
      expectError(await adminGet('/me', accessToken), 401, 'SESSION_EXPIRED');
      // And a former staff member can't start the sign-in either.
      await prisma.user.update({ where: { id }, data: { staffRole: null } });
      expectError(await signInStep(email), 401, 'WRONG_CREDENTIALS');
    });

    it('a deleted user’s staff token stops working', async () => {
      const { id, email } = await newUser(StaffRole.SUPER_ADMIN);
      const { accessToken } = await signInStaff(email);
      await prisma.user.delete({ where: { id } });
      expectError(await adminGet('/me', accessToken), 401, 'SESSION_EXPIRED');
    });
  });

  describe('audit log', () => {
    it('sign-in, setup, writes, views and sign-out each write a row, with no secrets', async () => {
      const { id, email } = await newUser(StaffRole.MODERATOR);
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      if (step.step !== 'totp-setup') throw new Error('expected setup');
      const code = totp(base32Decode(step.secret), now.getTime());
      const ip = nextIp();
      const session = dataOf<AdminSession>(
        await totpStep(step.ticket, code, ip).expect(200),
      );
      const token = session.accessToken;

      const targetId = '7b0c9a7e-1111-4222-8333-944455556666';
      const privateText = 'please pray for my secret struggle';
      await adminPost(`/test-e2e/circles/${targetId}/close`, token, {
        reason: privateText,
        password: PASSWORD,
      })
        .set('X-Forwarded-For', ip)
        .expect(200);
      await adminPost('/test-e2e/things', token, { note: privateText }).expect(
        201,
      );
      await adminPost('/test-e2e/in-tx/t-1', token).expect(201);
      await adminGet(`/test-e2e/users/${targetId}`, token).expect(200);
      await adminGet('/test-e2e/moderation', token).expect(200); // a plain GET: no row
      await adminPost('/test-e2e/fails', token).expect(500); // failed: no row
      await adminGet('/test-e2e/undecorated', token).expect(403); // denied: no row
      await adminPost('/auth/sign-out', token).expect(204);

      const rows = await auditRows(id);
      // Rows from one request can share a millisecond: compare by action.
      expect(
        rows
          .map((r) => [r.action, r.targetType, r.targetId, r.actorType])
          .sort(),
      ).toEqual(
        [
          ['staff.totp-enabled', 'user', id, ActorType.STAFF],
          ['staff.sign-in', 'user', id, ActorType.STAFF],
          ['circle.close', 'circle', targetId, ActorType.STAFF],
          ['POST /test-e2e/things', null, null, ActorType.STAFF],
          ['thing.bulk', 'thing', 't-1', ActorType.STAFF],
          ['user.view', 'user', targetId, ActorType.STAFF],
          ['staff.sign-out', null, null, ActorType.STAFF],
        ].sort(),
      );
      const row = (action: string) => rows.find((r) => r.action === action)!;
      expect(rows.every((r) => r.actorId === id)).toBe(true);
      expect(row('staff.sign-in').ip).toBe(ip);
      expect(row('circle.close').ip).toBe(ip);
      expect(row('staff.sign-in').meta).toEqual({
        role: 'MODERATOR',
        totpSetup: true,
      });
      expect(row('circle.close').meta).toEqual({
        method: 'POST',
        route: '/test-e2e/circles/:id/close',
        status: 200,
        fields: ['password', 'reason'],
        role: 'MODERATOR',
      });
      expect(row('POST /test-e2e/things').meta).toMatchObject({
        fields: ['note'],
      });
      expect(row('thing.bulk').meta).toEqual({ count: 3 });

      const everything = JSON.stringify(rows);
      for (const secret of [
        privateText,
        PASSWORD,
        code,
        step.ticket,
        step.secret,
        token,
      ]) {
        expect(everything).not.toContain(secret);
      }
    });
  });

  describe('npm run admin:create (createStaff)', () => {
    it('makes an existing user a SUPER_ADMIN, with a SYSTEM audit row', async () => {
      const { id, email } = await newUser(null);
      const result = await createStaff(
        { prisma, crypto, sessions },
        {
          email: `  ${email.toUpperCase()} `,
          role: StaffRole.SUPER_ADMIN,
          now: START,
        },
      );
      expect(result).toEqual({
        userId: id,
        created: false,
        previousRole: null,
        role: 'SUPER_ADMIN',
        totpReset: false,
        setupCode: expect.stringMatching(
          /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/,
        ) as unknown,
        setupCodeExpiresAt: new Date(START.getTime() + 24 * 3600_000),
      });
      setupCodes.set(email, result.setupCode!);
      const user = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(user.staffRole).toBe('SUPER_ADMIN');
      const [row] = await prisma.auditLog.findMany({ where: { targetId: id } });
      expect(row).toMatchObject({
        actorType: 'SYSTEM',
        actorId: null,
        action: 'staff.role-set',
        meta: {
          via: 'admin:create',
          created: false,
          from: null,
          to: 'SUPER_ADMIN',
          totpReset: false,
          setupCodeIssued: true,
        },
      });
      // Stored hashed only.
      const stored = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(stored.totpSetupCodeHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(stored)).not.toContain(result.setupCode);
      expect(JSON.stringify(row)).not.toContain(result.setupCode);

      // They can now sign in to the panel and set up two-factor.
      const session = await signInStaff(email);
      expect(session.staff.role).toBe('SUPER_ADMIN');
    });

    it('creates the account when no one uses the email (name + password needed)', async () => {
      const email = `new-admin-${Date.now()}${DOMAIN}`;
      await expect(
        createStaff({ prisma, crypto }, { email, role: StaffRole.SUPER_ADMIN }),
      ).rejects.toThrow(CreateStaffError);
      await expect(
        createStaff(
          { prisma, crypto },
          {
            email,
            name: 'Ada',
            password: 'password',
            role: StaffRole.SUPER_ADMIN,
          },
        ),
      ).rejects.toThrow(CreateStaffError);

      const result = await createStaff(
        { prisma, crypto },
        {
          email,
          name: 'Ada Admin',
          password: PASSWORD,
          role: StaffRole.SUPER_ADMIN,
          now: START,
        },
      );
      expect(result.created).toBe(true);
      setupCodes.set(email, result.setupCode!);
      const user = await prisma.user.findUniqueOrThrow({
        where: { email },
        include: { preferences: true },
      });
      expect(user).toMatchObject({
        name: 'Ada Admin',
        staffRole: 'SUPER_ADMIN',
      });
      expect(user.preferences).not.toBeNull();
      // The key is wrapped for this user, as for any sign-up.
      await expect(crypto.forUser(user.id)).resolves.toBeDefined();
      await signInStaff(email);
    });

    it('--reset-totp clears two-factor and ends their sessions', async () => {
      const { id, email } = await newUser(StaffRole.MODERATOR);
      const { accessToken } = await signInStaff(email);
      // Two-factor on: a role change alone needs no code.
      const plain = await createStaff(
        { prisma, crypto, sessions },
        { email, role: StaffRole.MODERATOR, now: START },
      );
      expect(plain.setupCode).toBeNull();
      const reset = await createStaff(
        { prisma, crypto, sessions },
        { email, role: StaffRole.MODERATOR, resetTotp: true, now: START },
      );
      expectError(await adminGet('/me', accessToken), 401, 'SESSION_EXPIRED');
      const user = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(user.totpEnabledAt).toBeNull();
      expect(user.totpSecretEnc).toBeNull();
      const step = dataOf<AdminSignInStep>(await signInStep(email).expect(200));
      expect(step.step).toBe('totp-setup');
      // The old code no longer works (the reset made a new one), the new one does.
      if (step.step !== 'totp-setup') throw new Error('expected setup');
      tick(30);
      const secret = base32Decode(step.secret);
      expectError(
        await totpStep(step.ticket, totp(secret, now.getTime())),
        401,
        'TOTP_SETUP_CODE_INVALID',
      );
      await totpStep(
        step.ticket,
        totp(secret, now.getTime()),
        nextIp(),
        reset.setupCode,
      ).expect(200);
    });
  });
});

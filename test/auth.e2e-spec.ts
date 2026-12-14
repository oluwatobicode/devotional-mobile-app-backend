import { Controller, Get, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { Throttle } from '@nestjs/throttler';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CurrentUser } from '../src/common/decorators/current-user.decorator';
import { Public } from '../src/common/decorators/public.decorator';
import type { AuthContext } from '../src/common/types/request.types';
import { sha256 } from '../src/common/utils/token';
import { AppStatusService } from '../src/modules/app-status/app-status.service';
import {
  APP_STATUS_SETTING_KEY,
  AppStatusSetting,
  FALLBACK_APP_STATUS,
} from '../src/modules/app-status/dto/app-status.dto';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import {
  REDIS_KEYS,
  SESSION_TTL_SEC,
  SIGN_IN_LOCK_SEC,
} from '../src/modules/auth/auth.constants';
import {
  SessionService,
  type SessionRecord,
} from '../src/modules/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';
import type { AuthResult } from '../src/types/auth.types';

/**
 * Block 2.3: email sign-up / sign-in, Redis sessions, refresh rotation and
 * replay, the global SessionGuard, the sign-in lockout and per-user limits.
 * Runs against the test database and Redis db (flushes Redis between tests).
 */

/** Routes that only exist in this test. */
@Controller('test-auth')
class AuthTestController {
  /** A protected route (no @Public()). */
  @Get('me')
  me(@CurrentUser() auth: AuthContext): AuthContext {
    return auth;
  }

  /** Protected, with a tiny limit, to see who the rate limiter counts. */
  @Get('limited')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  limited(@CurrentUser() auth: AuthContext): { userId: string } {
    return { userId: auth.userId };
  }

  /** Public, same tiny limit: counted per IP. */
  @Get('public-limited')
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  publicLimited(): { ok: true } {
    return { ok: true };
  }
}

// bcrypt (cost 12) makes these slower than other e2e tests on a busy machine.
jest.setTimeout(60_000);

const DOMAIN = '@auth-e2e.test';
const PASSWORD = 'quiet morning bread 7';
type ErrorBody = { error: { code: string; message: string } };

const resultOf = (res: request.Response) =>
  (res.body as { data: AuthResult }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let ipCounter = 0;
/** A fresh client IP (trust proxy 1: X-Forwarded-For is req.ip). */
const nextIp = () =>
  `10.23.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function createApp(
  build?: (b: ReturnType<typeof Test.createTestingModule>) => void,
): Promise<INestApplication<App>> {
  const builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: [AuthTestController],
  });
  build?.(builder);
  const moduleFixture: TestingModule = await builder.compile();
  const app = moduleFixture.createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  return app;
}

describe('Auth: sessions and email sign-in (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sessions: SessionService;
  let tokens: AccessTokenService;
  let emailCounter = 0;

  const http = () => request(app.getHttpServer());
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++emailCounter}${DOMAIN}`;

  const signUp = (body: Record<string, unknown>, ip = nextIp()): request.Test =>
    http().post('/v1/auth/sign-up').set('X-Forwarded-For', ip).send(body);
  const signIn = (email: string, password: string, ip = nextIp()) =>
    http()
      .post('/v1/auth/sign-in')
      .set('X-Forwarded-For', ip)
      .send({ email, password });
  const refresh = (refreshToken: string, ip = nextIp()) =>
    http()
      .post('/v1/auth/refresh')
      .set('X-Forwarded-For', ip)
      .send({ refreshToken });
  const me = (accessToken: string) =>
    http()
      .get('/v1/test-auth/me')
      .set('Authorization', `Bearer ${accessToken}`);

  /** Signs up a new user and returns the email and the auth result. */
  async function newUser(
    extra: Record<string, unknown> = {},
  ): Promise<{ email: string; auth: AuthResult }> {
    const email = newEmail();
    const res = await signUp({
      name: 'Treasure Odetokun',
      email,
      password: PASSWORD,
      ...extra,
    }).expect(201);
    return { email, auth: resultOf(res) };
  }

  const expectError = (
    res: request.Response,
    status: number,
    code: string,
  ): void => {
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });
    expect(Object.keys(res.body as object)).toEqual(['error']);
  };

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sessions = app.get(SessionService);
    tokens = app.get(AccessTokenService);
    await cleanUsers();
  });

  afterAll(async () => {
    await cleanUsers();
    await redis.client.flushdb();
    await app.close();
  });

  // Fresh rate-limit and lockout counters for every test.
  beforeEach(() => redis.client.flushdb());

  describe('sign up', () => {
    it('creates the user with a wrapped data key and default Preferences, and returns the app’s User with tokens', async () => {
      const email = newEmail();
      const res = await signUp({
        name: '  Treasure Odetokun ',
        email: `  ${email.toUpperCase()} `,
        password: PASSWORD,
        timezone: 'America/New_York',
      }).expect(201);

      const body = resultOf(res);
      expect(Object.keys(body).sort()).toEqual(
        ['accessToken', 'expiresIn', 'refreshToken', 'user'].sort(),
      );
      expect(body.user).toEqual({
        id: expect.any(String) as string,
        name: 'Treasure Odetokun',
        email,
        emailVerified: false,
        joinedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      });
      expect(body.expiresIn).toBe(900);
      expect(body.accessToken.split('.')).toHaveLength(3);
      expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: body.user.id },
        include: { preferences: true },
      });
      expect(row.email).toBe(email);
      expect(row.timezone).toBe('America/New_York');
      expect(row.passwordHash).toMatch(/^\$2[aby]\$12\$/);
      expect(row.dekWrapped.length).toBeGreaterThan(32);
      expect(row.preferences).toMatchObject({
        tracks: ['BIBLE', 'PRAYER'],
        quietTime: 'MORNING',
        theme: 'system',
        avatar: 'lamb',
        wardrobe: [],
        prayerSettings: {
          minutes: 15,
          splitRounds: false,
          gentleBell: true,
          keepScreenOn: true,
        },
        notifyCircles: false,
      });

      // Only the hash and the wrapped key are stored: no password or token anywhere.
      const stored = JSON.stringify(row, (_, v: unknown) =>
        typeof v === 'bigint' ? String(v) : v,
      );
      expect(stored).not.toContain(PASSWORD);
      expect(stored).not.toContain(body.refreshToken);
      expect(stored).not.toContain(body.accessToken);
    });

    it('defaults the time zone to Africa/Lagos when missing or not a real zone, and normalises its case', async () => {
      const none = await newUser();
      const bad = await newUser({ timezone: 'Mars/Olympus_Mons' });
      const odd = await newUser({ timezone: 'africa/lagos' });
      const ny = await newUser({ timezone: 'america/new_york' });
      const zones = await prisma.user.findMany({
        where: {
          id: {
            in: [none, bad, odd, ny].map((u) => u.auth.user.id),
          },
        },
        select: { id: true, timezone: true },
      });
      const zoneOf = (u: { auth: AuthResult }) =>
        zones.find((z) => z.id === u.auth.user.id)?.timezone;
      expect(zoneOf(none)).toBe('Africa/Lagos');
      expect(zoneOf(bad)).toBe('Africa/Lagos');
      expect(zoneOf(odd)).toBe('Africa/Lagos');
      expect(zoneOf(ny)).toBe('America/New_York');
    });

    it('a used email (in any case) is 409 EMAIL_IN_USE "Email already in use"', async () => {
      const { email } = await newUser();
      const res = await signUp({
        name: 'Someone Else',
        email: ` ${email.toUpperCase()}`,
        password: 'another fine password',
      }).expect(409);
      expect(res.body).toEqual({
        error: { code: 'EMAIL_IN_USE', message: 'Email already in use' },
      });
    });

    it('two sign-ups with the same email at once: one 201, one 409', async () => {
      const email = newEmail('race');
      const body = { name: 'Racer', email, password: PASSWORD };
      const results = await Promise.all([signUp(body), signUp(body)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
    });

    it('weak passwords are refused with the strength message', async () => {
      const email = newEmail();
      const cases: [string, string][] = [
        ['short', 'Your password needs at least 8 characters.'],
        [
          'password123',
          'That password is too common and easy to guess. Please choose another.',
        ],
        [
          email,
          'Your password can’t be your email or name. Please choose another.',
        ],
      ];
      for (const [password, message] of cases) {
        const res = await signUp({ name: 'Tess', email, password }).expect(400);
        expect(res.body).toEqual({
          error: { code: 'WEAK_PASSWORD', message },
        });
      }
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it('bad input is 400 VALIDATION_FAILED with a friendly message', async () => {
      const res = await signUp({
        name: 'Tess',
        email: 'not-an-email',
        password: PASSWORD,
      }).expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Please enter a valid email address.',
        },
      });
      const noName = await signUp({
        name: '   ',
        email: newEmail(),
        password: PASSWORD,
      }).expect(400);
      expect(errorOf(noName).message).toBe('Please add your name.');
    });
  });

  describe('the whole session lifecycle', () => {
    it('sign up → sign in → protected route → refresh → replaying the old refresh token ends the session', async () => {
      const { email, auth: signedUp } = await newUser();

      // Sign in (email in another case) on a second phone.
      const signedIn = resultOf(
        await signIn(email.toUpperCase(), PASSWORD).expect(200),
      );
      expect(signedIn.user).toEqual(signedUp.user);

      const meRes = await me(signedIn.accessToken).expect(200);
      const ctx = (meRes.body as { data: AuthContext }).data;
      expect(ctx.userId).toBe(signedUp.user.id);
      expect(ctx.sessionId).toEqual(expect.any(String));

      // Refresh: a new pair; the same session continues.
      const refreshed = resultOf(
        await refresh(signedIn.refreshToken).expect(200),
      );
      expect(refreshed.user).toEqual(signedUp.user);
      expect(refreshed.refreshToken).not.toBe(signedIn.refreshToken);
      expect(refreshed.accessToken).not.toBe(signedIn.accessToken);
      expect(refreshed.expiresIn).toBe(900);
      const afterRefresh = await me(refreshed.accessToken).expect(200);
      expect((afterRefresh.body as { data: AuthContext }).data).toEqual(ctx);

      // Replay the spent refresh token: 401, and the session is gone.
      const replay = await refresh(signedIn.refreshToken).expect(401);
      expect(replay.body).toEqual({
        error: {
          code: 'SESSION_EXPIRED',
          message: 'Your session has ended. Please sign in again.',
        },
      });
      expectError(await me(refreshed.accessToken), 401, 'SESSION_EXPIRED');
      expectError(await me(signedIn.accessToken), 401, 'SESSION_EXPIRED');
      expectError(
        await refresh(refreshed.refreshToken),
        401,
        'SESSION_EXPIRED',
      );

      // The sign-up session on the first phone is untouched.
      await me(signedUp.accessToken).expect(200);
    });

    it('sign out ends this session at once (access and refresh tokens), and only this one', async () => {
      const { email, auth: other } = await newUser();
      const auth = resultOf(await signIn(email, PASSWORD).expect(200));
      await me(auth.accessToken).expect(200);

      await http()
        .post('/v1/auth/sign-out')
        .set('Authorization', `Bearer ${auth.accessToken}`)
        .expect(204)
        .expect((res) => expect(res.text).toBe(''));

      expectError(await me(auth.accessToken), 401, 'SESSION_EXPIRED');
      expectError(await refresh(auth.refreshToken), 401, 'SESSION_EXPIRED');
      expectError(
        await http()
          .post('/v1/auth/sign-out')
          .set('Authorization', `Bearer ${auth.accessToken}`),
        401,
        'SESSION_EXPIRED',
      );
      await me(other.accessToken).expect(200);
    });

    it('sign out without a token is 401 UNAUTHORIZED', async () => {
      expectError(await http().post('/v1/auth/sign-out'), 401, 'UNAUTHORIZED');
    });

    it('revokeAll signs out every device, or every other device', async () => {
      const { email, auth: first } = await newUser();
      const second = resultOf(await signIn(email, PASSWORD).expect(200));
      const third = resultOf(await signIn(email, PASSWORD).expect(200));
      const keepCtx = (
        (await me(third.accessToken).expect(200)).body as {
          data: AuthContext;
        }
      ).data;

      await expect(
        sessions.revokeAll(first.user.id, keepCtx.sessionId),
      ).resolves.toBe(2);
      expectError(await me(first.accessToken), 401, 'SESSION_EXPIRED');
      expectError(await me(second.accessToken), 401, 'SESSION_EXPIRED');
      expectError(await refresh(second.refreshToken), 401, 'SESSION_EXPIRED');
      await me(third.accessToken).expect(200);

      await expect(sessions.revokeAll(first.user.id)).resolves.toBe(1);
      expectError(await me(third.accessToken), 401, 'SESSION_EXPIRED');
      expect(
        await redis.client.smembers(REDIS_KEYS.userSessions(first.user.id)),
      ).toEqual([]);
    });

    it('concurrent refreshes with one token: exactly one succeeds; the duplicates count as a replay', async () => {
      const { auth } = await newUser();
      const ip = nextIp();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => refresh(auth.refreshToken, ip)),
      );
      const ok = results.filter((r) => r.status === 200);
      const refused = results.filter((r) => r.status !== 200);
      expect(ok).toHaveLength(1);
      expect(refused).toHaveLength(7);
      for (const r of refused) expectError(r, 401, 'SESSION_EXPIRED');
      // Strict reuse detection: the app must refresh one at a time.
      expectError(
        await me(resultOf(ok[0]).accessToken),
        401,
        'SESSION_EXPIRED',
      );
    });

    it('a refresh token never seen before is 401 SESSION_EXPIRED; a missing one is 400', async () => {
      expectError(await refresh('x'.repeat(43)), 401, 'SESSION_EXPIRED');
      expectError(
        await http().post('/v1/auth/refresh').send({}),
        400,
        'VALIDATION_FAILED',
      );
    });
  });

  describe('Redis session layout', () => {
    it('session:{sid} holds the user, times and device (no secrets) with a 30-day TTL; refresh:{sha256} points to it', async () => {
      const { email } = await newUser();
      const res = await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .set('User-Agent', 'Lamba/2.0 (iPhone)')
        .set('X-App-Platform', 'ios')
        .set('X-App-Version', '2.0.1')
        .send({ email, password: PASSWORD })
        .expect(200);
      const auth = resultOf(res);
      const { sessionId } = (
        (await me(auth.accessToken).expect(200)).body as { data: AuthContext }
      ).data;

      const raw = await redis.client.get(REDIS_KEYS.session(sessionId));
      const session = JSON.parse(raw!) as SessionRecord;
      expect(session).toEqual({
        userId: auth.user.id,
        createdAt: expect.any(String) as string,
        lastSeenAt: expect.any(String) as string,
        userAgent: 'Lamba/2.0 (iPhone)',
        platform: 'ios',
        appVersion: '2.0.1',
      });
      expect(raw).not.toContain(auth.refreshToken);
      expect(raw).not.toContain(PASSWORD);

      const ttl = await redis.client.ttl(REDIS_KEYS.session(sessionId));
      expect(ttl).toBeGreaterThan(SESSION_TTL_SEC - 60);
      expect(
        await redis.client.sismember(
          REDIS_KEYS.userSessions(auth.user.id),
          sessionId,
        ),
      ).toBe(1);
      expect(
        await redis.client.get(REDIS_KEYS.refresh(sha256(auth.refreshToken))),
      ).toBe(sessionId);
      // The raw token is never a key.
      const keys = await redis.client.keys(`${REDIS_KEY_PREFIX}*`);
      expect(keys.join(' ')).not.toContain(auth.refreshToken);
      expect(keys.join(' ')).not.toContain(email);
    });

    it('a request extends the session TTL only when it was last seen an hour or more ago', async () => {
      const { auth } = await newUser();
      const { sessionId } = (
        (await me(auth.accessToken).expect(200)).body as { data: AuthContext }
      ).data;
      const key = REDIS_KEYS.session(sessionId);
      const stored = JSON.parse(
        (await redis.client.get(key))!,
      ) as SessionRecord;

      // Seen 10 minutes ago, TTL artificially short: left alone.
      const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
      await redis.client.set(
        key,
        JSON.stringify({ ...stored, lastSeenAt: tenMinAgo }),
        'EX',
        1000,
      );
      await me(auth.accessToken).expect(200);
      expect(await redis.client.ttl(key)).toBeLessThanOrEqual(1000);

      // Seen two hours ago: back to 30 days, lastSeenAt moves.
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
      await redis.client.set(
        key,
        JSON.stringify({ ...stored, lastSeenAt: twoHoursAgo }),
        'EX',
        1000,
      );
      await me(auth.accessToken).expect(200);
      expect(await redis.client.ttl(key)).toBeGreaterThan(SESSION_TTL_SEC - 60);
      const after = JSON.parse((await redis.client.get(key))!) as SessionRecord;
      expect(Date.parse(after.lastSeenAt)).toBeGreaterThan(Date.now() - 60_000);
    });
  });

  describe('sign-in errors and lockout', () => {
    it('unknown email and wrong password give the same answer and take similar time', async () => {
      const { email } = await newUser();
      const timed = async (e: string, p: string) => {
        const started = Date.now();
        const res = await signIn(e, p).expect(401);
        return { body: res.body as ErrorBody, ms: Date.now() - started };
      };
      // Warm both paths once, then take the fastest of 3 tries each (the
      // fastest is the least disturbed by a busy machine).
      await timed(email, 'wrong password 0');
      await timed(newEmail('nobody'), 'wrong password 0');
      const wrongRuns: { body: ErrorBody; ms: number }[] = [];
      const unknownRuns: { body: ErrorBody; ms: number }[] = [];
      for (let i = 1; i <= 3; i++) {
        wrongRuns.push(await timed(email, `wrong password ${i}`));
        unknownRuns.push(
          await timed(newEmail('nobody'), `wrong password ${i}`),
        );
      }
      const fastest = (runs: { ms: number }[]) =>
        Math.min(...runs.map((r) => r.ms));
      const wrong = { body: wrongRuns[0].body, ms: fastest(wrongRuns) };
      const unknown = { body: unknownRuns[0].body, ms: fastest(unknownRuns) };

      const expected = {
        error: {
          code: 'WRONG_CREDENTIALS',
          message: 'Wrong email or password',
        },
      };
      expect(wrong.body).toEqual(expected);
      expect(unknown.body).toEqual(expected);
      // Both ran bcrypt (cost 12): neither is a fast "no such user".
      expect(unknown.ms).toBeGreaterThan(wrong.ms * 0.4);
      expect(wrong.ms).toBeGreaterThan(unknown.ms * 0.4);
      for (const r of [...wrongRuns, ...unknownRuns]) {
        expect(r.body).toEqual(expected);
      }
    });

    it('5 failures for one email + IP → the 6th try is 429 TOO_MANY_ATTEMPTS, even with the right password; another IP or email is not locked; it clears after 15 minutes', async () => {
      const { email } = await newUser();
      const other = await newUser();
      const ip = nextIp();

      for (let i = 1; i <= 5; i++) {
        expectError(
          await signIn(email, `wrong password ${i}`, ip),
          401,
          'WRONG_CREDENTIALS',
        );
      }

      const locked = await signIn(email, PASSWORD, ip).expect(429);
      expect(locked.body).toEqual({
        error: {
          code: 'TOO_MANY_ATTEMPTS',
          message:
            'Too many tries. Please wait 15 minutes and try again, or reset your password.',
        },
      });

      // The pause is 15 minutes, for this email + IP only.
      const key = REDIS_KEYS.signInFails(sha256(email), ip);
      const ttl = await redis.client.ttl(key);
      expect(ttl).toBeGreaterThan(SIGN_IN_LOCK_SEC - 60);
      expect(ttl).toBeLessThanOrEqual(SIGN_IN_LOCK_SEC);
      await signIn(email, PASSWORD, nextIp()).expect(200);
      await signIn(other.email, PASSWORD, ip).expect(200);

      // Fast-forward: the counter expires as it would after 15 minutes.
      await redis.client.pexpire(key, 1);
      await new Promise((r) => setTimeout(r, 20));
      await signIn(email, PASSWORD, ip).expect(200);
    });

    it('parallel wrong passwords can’t get past the 5 tries (each try is counted before bcrypt runs)', async () => {
      const { email } = await newUser();
      const ip = nextIp();
      // Before the fix, all 12 passed the "locked?" check before any failure
      // was recorded, so each got a bcrypt guess.
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          signIn(email, `parallel guess ${i}`, ip),
        ),
      );
      const codes = results.map((r) => errorOf(r).code);
      expect(codes.filter((c) => c === 'WRONG_CREDENTIALS')).toHaveLength(5);
      expect(codes.filter((c) => c === 'TOO_MANY_ATTEMPTS')).toHaveLength(7);
      expectError(await signIn(email, PASSWORD, ip), 429, 'TOO_MANY_ATTEMPTS');
    });

    it('a successful sign-in resets the failure count', async () => {
      const { email } = await newUser();
      const ip = nextIp();
      for (let i = 0; i < 4; i++)
        await signIn(email, 'nope nope', ip).expect(401);
      await signIn(email, PASSWORD, ip).expect(200);
      for (let i = 0; i < 4; i++)
        await signIn(email, 'nope nope', ip).expect(401);
      await signIn(email, PASSWORD, ip).expect(200);
    });

    it('unknown emails are locked out the same way (no hint that they don’t exist)', async () => {
      const email = newEmail('ghost');
      const ip = nextIp();
      for (let i = 0; i < 5; i++)
        await signIn(email, 'nope nope', ip).expect(401);
      expectError(
        await signIn(email, 'nope nope', ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
    });
  });

  describe('the session guard', () => {
    it('every previously public route still works without a token', async () => {
      await http().get('/v1/health').expect(200);
      await http().get('/v1/app-status').expect(200);
      await http().get('/v1/app-status?platform=ios').expect(200);
      await http().get('/v1/sermons').expect(200);
      const today = await http().get('/v1/sermons/today');
      expect([200, 404]).toContain(today.status);
      if (today.status === 404) {
        expect(errorOf(today).code).toBe('SERMON_NOT_FOUND');
      }
      // Unknown routes are still a 404, not a 401.
      expectError(await http().get('/v1/nope'), 404, 'NOT_FOUND');
    });

    it('a protected route without a token, or with a bad one, is 401 UNAUTHORIZED', async () => {
      const url = '/v1/test-auth/me';
      const res = await http().get(url).expect(401);
      expect(res.body).toEqual({
        error: { code: 'UNAUTHORIZED', message: 'Please sign in again.' },
      });

      for (const header of [
        'Bearer',
        'Bearer not-a-jwt',
        'Basic dXNlcjpwYXNz',
        'bearer a.b.c',
      ]) {
        expectError(
          await http().get(url).set('Authorization', header),
          401,
          'UNAUTHORIZED',
        );
      }

      // Right shape, wrong secret.
      const { auth } = await newUser();
      const forged = await new AccessTokenService('x'.repeat(40)).sign({
        userId: auth.user.id,
        sessionId: 'whatever',
      });
      expectError(await me(forged.accessToken), 401, 'UNAUTHORIZED');

      // A tampered payload (another user id) fails the signature.
      const [h, , s] = auth.accessToken.split('.');
      const payload = Buffer.from(
        JSON.stringify({ sub: 'someone-else', sid: 'x' }),
      ).toString('base64url');
      expectError(await me(`${h}.${payload}.${s}`), 401, 'UNAUTHORIZED');
    });

    it('an expired token, or a valid one whose session is gone, is 401 SESSION_EXPIRED', async () => {
      const { auth } = await newUser();
      const { sessionId } = (
        (await me(auth.accessToken).expect(200)).body as { data: AuthContext }
      ).data;

      const expired = await tokens.sign(
        { userId: auth.user.id, sessionId },
        new Date(Date.now() - 16 * 60_000),
      );
      expectError(await me(expired.accessToken), 401, 'SESSION_EXPIRED');

      const noSession = await tokens.sign({
        userId: auth.user.id,
        sessionId: 'b3c1a0e4-0000-4000-8000-000000000000',
      });
      expectError(await me(noSession.accessToken), 401, 'SESSION_EXPIRED');

      // A token naming another user than its session's is refused too.
      const mismatched = await tokens.sign({
        userId: 'someone-else',
        sessionId,
      });
      expectError(await me(mismatched.accessToken), 401, 'SESSION_EXPIRED');
    });

    it('maintenance answers 503 before auth (no token needed to learn about it)', async () => {
      const appStatus = app.get(AppStatusService);
      const saved = await prisma.appSetting.findUnique({
        where: { key: APP_STATUS_SETTING_KEY },
      });
      const set = async (value: AppStatusSetting) => {
        await prisma.appSetting.upsert({
          where: { key: APP_STATUS_SETTING_KEY },
          create: { key: APP_STATUS_SETTING_KEY, value },
          update: { value },
        });
        await appStatus.invalidate();
      };
      try {
        await set({ ...FALLBACK_APP_STATUS, maintenance: true, message: null });
        expectError(await http().get('/v1/test-auth/me'), 503, 'MAINTENANCE');
        expectError(await signIn(newEmail(), PASSWORD), 503, 'MAINTENANCE');
      } finally {
        await set(
          (saved?.value as AppStatusSetting | undefined) ?? {
            ...FALLBACK_APP_STATUS,
          },
        );
      }
    });
  });

  describe('rate limits', () => {
    it('signed-in requests are counted per user, whatever the IP; public ones per IP', async () => {
      const a = await newUser();
      const b = await newUser();
      const ip1 = nextIp();
      const ip2 = nextIp();
      const limited = (token: string, ip: string) =>
        http()
          .get('/v1/test-auth/limited')
          .set('Authorization', `Bearer ${token}`)
          .set('X-Forwarded-For', ip);

      for (let i = 0; i < 3; i++)
        await limited(a.auth.accessToken, ip1).expect(200);
      // Same user from another IP: still over the limit.
      expectError(await limited(a.auth.accessToken, ip2), 429, 'RATE_LIMITED');
      // Another user on the same IP (church Wi-Fi): not affected.
      await limited(b.auth.accessToken, ip1).expect(200);

      const pub = (ip: string) =>
        http().get('/v1/test-auth/public-limited').set('X-Forwarded-For', ip);
      for (let i = 0; i < 3; i++) await pub(ip1).expect(200);
      expectError(await pub(ip1), 429, 'RATE_LIMITED');
      await pub(ip2).expect(200);
    });

    it('sign-in is limited to 20 a minute per IP (counted before the body is checked)', async () => {
      const ip = nextIp();
      const bad = () =>
        http().post('/v1/auth/sign-in').set('X-Forwarded-For', ip).send({});
      for (let i = 0; i < 20; i++) await bad().expect(400);
      expectError(await bad(), 429, 'RATE_LIMITED');
      expectError(
        await signIn(newEmail('spray'), PASSWORD, ip),
        429,
        'RATE_LIMITED',
      );
      // Another IP is unaffected.
      await signIn(newEmail('spray'), PASSWORD).expect(401);
    });

    it('sign-up and refresh have their own per-IP limits (10 and 30 a minute)', async () => {
      const ip = nextIp();
      for (let i = 0; i < 10; i++) await signUp({}, ip).expect(400);
      expectError(await signUp({}, ip), 429, 'RATE_LIMITED');
      for (let i = 0; i < 30; i++) await refresh('', ip).expect(400);
      expectError(await refresh('', ip), 429, 'RATE_LIMITED');
    });
  });
});

describe('Auth with Redis down (e2e)', () => {
  let app: INestApplication<App>;
  let deadRedis: Redis;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    deadRedis = new Redis('redis://127.0.0.1:1', {
      keyPrefix: REDIS_KEY_PREFIX,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    deadRedis.on('error', () => undefined);
    await deadRedis.connect().catch(() => undefined);

    app = await createApp((b) => {
      b.overrideProvider(RedisService).useValue({
        client: deadRedis,
        ping: () => Promise.reject(new Error('redis down')),
      });
    });
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('a protected route fails closed with 503 AUTH_UNAVAILABLE, even with a valid token', async () => {
    const { accessToken } = await tokens.sign({
      userId: 'u1',
      sessionId: 's1',
    });
    const res = await request(app.getHttpServer())
      .get('/v1/test-auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(503);
    expect(res.body).toEqual({
      error: {
        code: 'AUTH_UNAVAILABLE',
        message:
          'We can’t reach your account right now. Please try again in a moment.',
      },
    });
  });

  it('without a token it is still a plain 401', () => {
    return request(app.getHttpServer()).get('/v1/test-auth/me').expect(401);
  });

  it('sign-in and refresh answer 503 AUTH_UNAVAILABLE, not 500', async () => {
    const signIn = await request(app.getHttpServer())
      .post('/v1/auth/sign-in')
      .send({ email: `nobody${DOMAIN}`, password: PASSWORD })
      .expect(503);
    expect((signIn.body as ErrorBody).error.code).toBe('AUTH_UNAVAILABLE');
    const refresh = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(43) })
      .expect(503);
    expect((refresh.body as ErrorBody).error.code).toBe('AUTH_UNAVAILABLE');
  });

  it('public routes keep working', async () => {
    await request(app.getHttpServer()).get('/v1/app-status').expect(200);
    await request(app.getHttpServer()).get('/v1/sermons').expect(200);
  });
});

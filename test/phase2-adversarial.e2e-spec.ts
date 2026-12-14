import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { AxiosInstance } from 'axios';
import type { Queue } from 'bullmq';
import Redis from 'ioredis';
import { base64url, exportPKCS8, generateKeyPair, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ERROR } from '../src/common/constants/messages.config';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { sha256 } from '../src/common/utils/token';
import { env } from '../src/config/env.validation';
import { AuthProvider, EmailTokenType } from '../src/generated/prisma/client';
import { MailWorkerModule } from '../src/mail/mail.processor';
import { MAIL_QUEUE } from '../src/mail/mail.queue';
import { MailService } from '../src/mail/mail.service';
import { LogTransport, MAIL_TRANSPORT } from '../src/mail/mail.transport';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  AppleAuthService,
  AppleTokenError,
  type AppleAuthConfig,
  type AppleProfile,
} from '../src/modules/auth/apple-auth.service';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  REDIS_KEYS,
} from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import { EmailVerificationService } from '../src/modules/auth/email-verification.service';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from '../src/modules/auth/google-auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import {
  APPLE_REVOKE_JOB_CONTEXT,
  APPLE_REVOKE_QUEUE,
  type AppleRevokeJobData,
} from '../src/modules/users/apple-revoke.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';
import type { AuthResult, MeResult } from '../src/types/auth.types';

/**
 * Phase 2 adversarial tests: races, outages, tampering and odd input
 * against auth and account (blocks 2.1–2.7).
 *
 * Races are made deterministic by pausing one request at a chosen point
 * (a one-shot spy on a service or Redis method) and running the other
 * request to completion inside the pause, rather than by timing.
 *
 * Tests marked `it.failing` (itBug) expose a real bug that the user decided
 * to accept for now: they assert the correct behaviour and currently fail.
 * Each says why above it. Tests whose comment starts with FIXED were bugs
 * found here and fixed since.
 */

/**
 * Accepted-risk bugs: `it.failing` so the suite stays green while they stay
 * visible. Run with P2_SHOW_BUGS=1 to see them fail as plain tests.
 */
const itBug = process.env.P2_SHOW_BUGS ? it : it.failing;

jest.setTimeout(60_000);

const DOMAIN = '@p2-adv.test';
const RUN = `e2e-p2adv-${Date.now()}`;
const PASSWORD = 'quiet morning bread 7';
const NEW_PASSWORD = 'evening psalms by lamplight 3';
const WRONG = 'not my password at all 9';
const BUNDLE_ID = 'com.treasure.lamba';

type ErrorBody = { error: { code: string; message: string } };
type MailCall = [string, string, Record<string, unknown>];
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let ipCounter = 0;
const nextIp = () =>
  `10.42.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

/** `"<status> <code>"` → how many responses had it. */
function tally(responses: request.Response[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const res of responses) {
    const key = `${res.status} ${errorOf(res)?.code ?? 'ok'}`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** The body is exactly `{ error: { code, message } }`, nothing more. */
function expectEnvelope(res: request.Response, status: number, code: string) {
  expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
    status,
    code,
  });
  expect(Object.keys(res.body as object)).toEqual(['error']);
  expect(Object.keys(errorOf(res)).sort()).toEqual(['code', 'message']);
  expect(typeof errorOf(res).message).toBe('string');
  expect(JSON.stringify(res.body)).not.toMatch(
    /stack|at \w+ \(|node_modules|\.ts:\d|Prisma|ioredis|ECONNREFUSED/i,
  );
}

/** A fixed-message error: the message must be the one in messages.config. */
function expectError(res: request.Response, status: number, code: string) {
  expectEnvelope(res, status, code);
  const fixed = (ERROR as Record<string, { message: string }>)[code];
  if (fixed) expect(errorOf(res).message).toBe(fixed.message);
}

class FakeGoogle {
  isConfigured(): boolean {
    return true;
  }
  verifyIdToken(idToken: string): Promise<GoogleProfile> {
    try {
      return Promise.resolve({
        // Issued just now unless the test says otherwise.
        issuedAt: Math.floor(Date.now() / 1000),
        ...(JSON.parse(idToken) as GoogleProfile),
      });
    } catch {
      return Promise.reject(new GoogleTokenError('bad token'));
    }
  }
}

/** The real Apple service (revoke request, client secret), fake identity tokens. */
class TestApple extends AppleAuthService {
  verifyIdentityToken(identityToken: string): Promise<AppleProfile> {
    try {
      return Promise.resolve({
        // Issued just now unless the test says otherwise.
        issuedAt: Math.floor(Date.now() / 1000),
        ...(JSON.parse(identityToken) as AppleProfile),
      });
    } catch {
      return Promise.reject(new AppleTokenError('bad token'));
    }
  }
}

/** The real method, bound, captured before a spy replaces it. */
function original<T extends object, K extends keyof T>(obj: T, key: K): T[K] {
  return (obj[key] as (...args: unknown[]) => unknown).bind(obj) as T[K];
}

const applePost = jest.fn();
let appleConfig: AppleAuthConfig;

async function buildApp(
  options: {
    worker?: boolean;
    customize?: (b: TestingModuleBuilder) => void;
  } = {},
): Promise<INestApplication<App>> {
  appleConfig ??= {
    bundleId: BUNDLE_ID,
    teamId: 'TEAM123456',
    keyId: 'KEY1234567',
    privateKey: await exportPKCS8(
      (await generateKeyPair('ES256', { extractable: true })).privateKey,
    ),
  };
  const builder = Test.createTestingModule({
    imports: options.worker ? [AppModule, MailWorkerModule] : [AppModule],
  })
    .overrideProvider(GoogleAuthService)
    .useValue(new FakeGoogle())
    .overrideProvider(AppleAuthService)
    .useValue(
      new TestApple(appleConfig, undefined, {
        post: applePost,
      } as unknown as AxiosInstance),
    );
  options.customize?.(builder);
  const app = (
    await builder.compile()
  ).createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  return app;
}

describe('Phase 2 adversarial (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  let sessions: SessionService;
  let verification: EmailVerificationService;
  let mail: MailService;
  let transport: LogTransport;
  let mailQueue: Queue;
  let revokeQueue: Queue<AppleRevokeJobData>;
  let mailSpy: jest.SpiedFunction<MailService['send']>;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++counter}${DOMAIN}`;
  const bearer = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);
  const authPost = (path: string, body: object, ip = nextIp()) =>
    http().post(`/v1/auth/${path}`).set('X-Forwarded-For', ip).send(body);
  const signIn = (email: string, password: string, ip = nextIp()) =>
    authPost('sign-in', { email, password }, ip);
  const refresh = (refreshToken: string) =>
    authPost('refresh', { refreshToken });
  const getMe = (token: string) => bearer(http().get('/v1/me'), token);
  const patchMe = (token: string, body: object) =>
    bearer(http().patch('/v1/me'), token).send(body);
  const changePassword = (
    token: string,
    currentPassword: string,
    newPassword = NEW_PASSWORD,
  ) =>
    bearer(http().post('/v1/me/password'), token).send({
      currentPassword,
      newPassword,
    });
  const deleteMe = (token: string, body: object) =>
    bearer(http().delete('/v1/me'), token).send(body);

  async function signUp(email = newEmail()): Promise<{
    email: string;
    auth: AuthResult;
  }> {
    const res = await authPost('sign-up', {
      name: 'Treasure Odetokun',
      email,
      password: PASSWORD,
    }).expect(201);
    return { email, auth: dataOf<AuthResult>(res) };
  }

  /** A second phone signed in to the same account. */
  async function secondSession(email: string, password = PASSWORD) {
    return dataOf<AuthResult>(await signIn(email, password).expect(200));
  }

  /** The token of the newest `template` email queued to `to`. */
  function tokenMailed(template: string, to: string): string {
    const calls = (mailSpy.mock.calls as unknown as MailCall[]).filter(
      ([t, addr]) => t === template && addr === to,
    );
    const token = calls.at(-1)?.[2].token;
    if (typeof token !== 'string') {
      throw new Error(`No ${template} email queued to ${to}`);
    }
    return token;
  }
  const mailsTo = (template: string, to: string) =>
    (mailSpy.mock.calls as unknown as MailCall[]).filter(
      ([t, addr]) => t === template && addr === to,
    ).length;

  /** A Google / Apple-only account (no password) with a session. */
  async function socialUser(
    provider: AuthProvider,
    appleRefreshToken?: string,
  ) {
    const email = newEmail(provider.toLowerCase());
    const sub = `${RUN}-${provider}-${++counter}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(crypto, {
          email,
          name: 'Ada Social',
          passwordHash: null,
          emailVerifiedAt: new Date(),
        }),
        identities: { create: { provider, providerUserId: sub, email } },
      },
    });
    if (appleRefreshToken) {
      await prisma.authIdentity.updateMany({
        where: { userId: user.id },
        data: {
          appleRefreshTokenEnc: await crypto.encryptFor(
            user.id,
            appleRefreshToken,
            APPLE_REFRESH_TOKEN_CONTEXT,
          ),
        },
      });
    }
    return {
      email,
      sub,
      auth: await app.get(AuthService).startSession(user, {}),
    };
  }

  const userCount = (id: string) => prisma.user.count({ where: { id } });

  const cleanUp = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    app = await buildApp({ worker: true });
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    crypto = app.get(CryptoService);
    sessions = app.get(SessionService);
    verification = app.get(EmailVerificationService);
    mail = app.get(MailService);
    transport = app.get<LogTransport>(MAIL_TRANSPORT);
    mailQueue = app.get<Queue>(getQueueToken(MAIL_QUEUE));
    revokeQueue = app.get<Queue<AppleRevokeJobData>>(
      getQueueToken(APPLE_REVOKE_QUEUE),
    );
    await mailQueue.obliterate({ force: true });
    await revokeQueue.obliterate({ force: true });
    await redis.client.flushdb();
    await cleanUp();
  });

  afterAll(async () => {
    await cleanUp();
    await mailQueue?.obliterate({ force: true });
    await revokeQueue?.obliterate({ force: true });
    await redis?.client.flushdb();
    await app?.close();
  });

  beforeEach(() => {
    applePost.mockReset();
    applePost.mockResolvedValue({ data: {} });
    // Calls through: records what was queued (tokens included).
    mailSpy = jest.spyOn(mail, 'send');
  });

  afterEach(() => jest.restoreAllMocks());

  // ───────────────────────── lockouts under concurrency ─────────────────────────

  describe('sign-in lockout (per email + IP)', () => {
    it('10 parallel wrong passwords: exactly 5 are checked, 5 get 429; then even the right one is 429', async () => {
      const { email } = await signUp();
      const ip = nextIp();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => signIn(email, WRONG, ip)),
      );
      expect(tally(results)).toEqual({
        '401 WRONG_CREDENTIALS': 5,
        '429 TOO_MANY_ATTEMPTS': 5,
      });
      for (const res of results) {
        if (res.status === 401) expectError(res, 401, 'WRONG_CREDENTIALS');
        else expectEnvelope(res, 429, 'TOO_MANY_ATTEMPTS');
      }
      expectEnvelope(
        await signIn(email, PASSWORD, ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      // The pause is a full 15 minutes from the 5th try.
      const ttl = await redis.client.ttl(
        REDIS_KEYS.signInFails(sha256(email), ip),
      );
      expect(ttl).toBeGreaterThan(890);
      expect(ttl).toBeLessThanOrEqual(900);
      // Another IP is not locked.
      await signIn(email, PASSWORD).expect(200);
    });

    it('a right password clears the count: 4 wrong, right, then 5 more wrong before the pause', async () => {
      const { email } = await signUp();
      const ip = nextIp();
      for (let i = 0; i < 4; i++) await signIn(email, WRONG, ip).expect(401);
      await signIn(email, PASSWORD, ip).expect(200);
      for (let i = 0; i < 5; i++) await signIn(email, WRONG, ip).expect(401);
      expectEnvelope(
        await signIn(email, PASSWORD, ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
    });

    it('email case and spaces do not give extra tries', async () => {
      const { email } = await signUp();
      const ip = nextIp();
      const variants = [
        email.toUpperCase(),
        ` ${email}`,
        `${email} `,
        email.replace(/^./, (c) => c.toUpperCase()),
        `  ${email.toUpperCase()}  `,
      ];
      for (const v of variants) await signIn(v, WRONG, ip).expect(401);
      expectEnvelope(
        await signIn(email, PASSWORD, ip),
        429,
        'TOO_MANY_ATTEMPTS',
      );
    });

    it('unknown email and wrong password give the same answer and both count', async () => {
      const { email } = await signUp();
      const unknown = await signIn(newEmail('nobody'), WRONG);
      const wrong = await signIn(email, WRONG);
      expectError(unknown, 401, 'WRONG_CREDENTIALS');
      expectError(wrong, 401, 'WRONG_CREDENTIALS');
      expect(unknown.body).toEqual(wrong.body);
    });
  });

  describe('shared per-user password counter (change password, PATCH email, DELETE /me)', () => {
    it('8 parallel wrong change-password tries: exactly 5 checked, 3 get 429', async () => {
      const { auth } = await signUp();
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          changePassword(auth.accessToken, WRONG),
        ),
      );
      expect(tally(results)).toEqual({
        '400 WRONG_PASSWORD': 5,
        '429 TOO_MANY_ATTEMPTS': 3,
      });
      expectEnvelope(
        await changePassword(auth.accessToken, PASSWORD),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      // Still signed in, and the password didn't change.
      await getMe(auth.accessToken).expect(200);
      await signIn(auth.user.email, PASSWORD).expect(200);
    });

    it('wrong passwords sent in parallel to all three routes share one budget of 5', async () => {
      const { auth } = await signUp();
      const t = auth.accessToken;
      const results = await Promise.all([
        ...Array.from({ length: 3 }, () => changePassword(t, WRONG)),
        ...Array.from({ length: 3 }, () =>
          patchMe(t, { email: newEmail('moved'), currentPassword: WRONG }),
        ),
        ...Array.from({ length: 3 }, () => deleteMe(t, { password: WRONG })),
      ]);
      expect(tally(results)).toEqual({
        '400 WRONG_PASSWORD': 5,
        '429 TOO_MANY_ATTEMPTS': 4,
      });
      // Paused everywhere, even with the right password; nothing changed.
      expectEnvelope(
        await deleteMe(t, { password: PASSWORD }),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      expectEnvelope(
        await patchMe(t, {
          email: newEmail('moved'),
          currentPassword: PASSWORD,
        }),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      expect(await userCount(auth.user.id)).toBe(1);
      const me = dataOf<MeResult>(await getMe(t).expect(200));
      expect(me.user.email).toBe(auth.user.email);
      // The sign-in lockout is separate: signing in still works.
      await signIn(auth.user.email, PASSWORD).expect(200);
    });

    it('a right password on any route clears the shared count', async () => {
      const { auth } = await signUp();
      const t = auth.accessToken;
      for (let i = 0; i < 4; i++) {
        expectError(
          await deleteMe(t, { password: WRONG }),
          400,
          'WRONG_PASSWORD',
        );
      }
      const moved = newEmail('moved');
      await patchMe(t, { email: moved, currentPassword: PASSWORD }).expect(200);
      for (let i = 0; i < 5; i++) {
        expectError(await changePassword(t, WRONG), 400, 'WRONG_PASSWORD');
      }
      expectEnvelope(
        await changePassword(t, PASSWORD),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      const ttl = await redis.client.ttl(
        REDIS_KEYS.changePasswordFails(auth.user.id),
      );
      expect(ttl).toBeGreaterThan(890);
      expect(ttl).toBeLessThanOrEqual(900);
    });

    it('two right password changes at once: exactly one wins', async () => {
      const { auth } = await signUp();
      const results = await Promise.all([
        changePassword(auth.accessToken, PASSWORD, NEW_PASSWORD),
        changePassword(auth.accessToken, PASSWORD, 'sunday choir practice 44'),
      ]);
      expect(tally(results)).toEqual({ '200 ok': 1, '400 WRONG_PASSWORD': 1 });
      const winner =
        results[0].status === 200 ? NEW_PASSWORD : 'sunday choir practice 44';
      const loser =
        winner === NEW_PASSWORD ? 'sunday choir practice 44' : NEW_PASSWORD;
      await signIn(auth.user.email, winner).expect(200);
      await signIn(auth.user.email, loser).expect(401);
      await signIn(auth.user.email, PASSWORD).expect(401);
    });
  });

  // ───────────────────────── refresh and session races ─────────────────────────

  describe('refresh races', () => {
    it('a replayed refresh token ends the session for everyone holding its tokens', async () => {
      const { auth } = await signUp();
      const first = dataOf<AuthResult>(
        await refresh(auth.refreshToken).expect(200),
      );
      await getMe(first.accessToken).expect(200);
      expectError(await refresh(auth.refreshToken), 401, 'SESSION_EXPIRED');
      expectError(await refresh(first.refreshToken), 401, 'SESSION_EXPIRED');
      expectError(await getMe(first.accessToken), 401, 'SESSION_EXPIRED');
    });

    it('the same refresh token 3 times at once: at most one 200, and the session ends', async () => {
      const { auth } = await signUp();
      const results = await Promise.all(
        Array.from({ length: 3 }, () => refresh(auth.refreshToken)),
      );
      const ok = results.filter((r) => r.status === 200);
      expect(ok.length).toBeLessThanOrEqual(1);
      for (const r of results) {
        if (r.status !== 200) expectError(r, 401, 'SESSION_EXPIRED');
      }
      // Whatever the winner got is dead too: the replay killed the session.
      for (const r of ok) {
        const pair = dataOf<AuthResult>(r);
        await getMe(pair.accessToken).expect(401);
        await refresh(pair.refreshToken).expect(401);
      }
      await getMe(auth.accessToken).expect(401);
    });

    it('refresh paused after spending its token while a password change signs this phone out → 401', async () => {
      const { auth: phoneA, email } = await signUp();
      const phoneB = await secondSession(email);
      const get = original(sessions, 'get');
      jest.spyOn(sessions, 'get').mockImplementationOnce(async (sid) => {
        await changePassword(phoneA.accessToken, PASSWORD).expect(200);
        return get(sid);
      });
      expectError(await refresh(phoneB.refreshToken), 401, 'SESSION_EXPIRED');
      await getMe(phoneB.accessToken).expect(401);
      await getMe(phoneA.accessToken).expect(200);
    });

    it('refresh paused after reading the session while a password change signs this phone out: its new tokens are dead', async () => {
      const { auth: phoneA, email } = await signUp();
      const phoneB = await secondSession(email);
      const issue = original(sessions, 'issueRefreshToken');
      jest
        .spyOn(sessions, 'issueRefreshToken')
        .mockImplementationOnce(async (sid) => {
          await changePassword(phoneA.accessToken, PASSWORD).expect(200);
          return issue(sid);
        });
      const res = await refresh(phoneB.refreshToken);
      // Documented: this refresh still answers 200 (it had already read a
      // live session), but nothing it returned works.
      expect(res.status).toBe(200);
      const pair = dataOf<AuthResult>(res);
      expectError(await getMe(pair.accessToken), 401, 'SESSION_EXPIRED');
      expectError(await refresh(pair.refreshToken), 401, 'SESSION_EXPIRED');
    });

    it('refresh racing sign-out of the same session: nothing usable is left', async () => {
      const { auth } = await signUp();
      const issue = original(sessions, 'issueRefreshToken');
      jest
        .spyOn(sessions, 'issueRefreshToken')
        .mockImplementationOnce(async (sid) => {
          await bearer(
            http().post('/v1/auth/sign-out'),
            auth.accessToken,
          ).expect(204);
          return issue(sid);
        });
      const res = await refresh(auth.refreshToken);
      expect(res.status).toBe(200);
      const pair = dataOf<AuthResult>(res);
      await getMe(pair.accessToken).expect(401);
      await refresh(pair.refreshToken).expect(401);
      await getMe(auth.accessToken).expect(401);

      // And in plain parallel, whatever the order:
      const other = await signUp();
      const [r, s] = await Promise.all([
        refresh(other.auth.refreshToken),
        bearer(http().post('/v1/auth/sign-out'), other.auth.accessToken),
      ]);
      expect(s.status).toBe(204);
      if (r.status === 200) {
        await getMe(dataOf<AuthResult>(r).accessToken).expect(401);
      } else {
        expectError(r, 401, 'SESSION_EXPIRED');
      }
    });

    // BUG (ACCEPTED RISK, not fixing (user decision).): SessionService.revokeAll reads the user's session set
    // (SMEMBERS) and deletes those ids in a second step. A session created in
    // between is not in the list and survives. Here a sign-in with the OLD
    // password lands in that gap (the password change has not committed yet,
    // so the old password is still the one in the database) and keeps a
    // working 30-day session after "every other session is signed out".
    // Possible fix: revoke atomically (one Lua script doing SMEMBERS + DEL),
    // and fence session creation with a per-user generation counter.
    itBug(
      'a sign-in landing between SMEMBERS and DEL of a password change does not survive it',
      async () => {
        const { auth: phoneA, email } = await signUp();
        let attacker: AuthResult | undefined;
        const smembers = original(redis.client, 'smembers');
        jest
          .spyOn(redis.client, 'smembers')
          .mockImplementationOnce(async (key: string) => {
            const ids = await smembers(key);
            attacker = dataOf<AuthResult>(
              await signIn(email, PASSWORD).expect(200),
            );
            return ids;
          });
        await changePassword(phoneA.accessToken, PASSWORD).expect(200);
        expect(attacker).toBeDefined();
        await getMe(attacker!.accessToken).expect(401);
      },
    );

    // BUG (ACCEPTED RISK, not fixing (user decision).): same root cause, wider window. Sign-in checks the
    // password (bcrypt, ~250 ms) and only then creates the session. If a
    // password change (or reset) commits and revokes everything in between,
    // the session is created afterwards and survives: someone who knew the
    // old password and keeps retrying sign-in can outlive the change.
    // Possible fix: a per-user session generation in Redis, read before the
    // password check and compared atomically when the session is created
    // (Lua); revokeAll bumps it.
    itBug(
      'a sign-in that checked the old password just before a password change does not keep a session',
      async () => {
        const { auth: phoneA, email } = await signUp();
        const create = original(sessions, 'create');
        jest
          .spyOn(sessions, 'create')
          .mockImplementationOnce(async (...args) => {
            await changePassword(phoneA.accessToken, PASSWORD).expect(200);
            return create(...args);
          });
        const res = await signIn(email, PASSWORD);
        if (res.status === 200) {
          await getMe(dataOf<AuthResult>(res).accessToken).expect(401);
        }
      },
    );

    // BUG (ACCEPTED RISK, not fixing (user decision).): as above, for a password reset (which should sign out
    // every session).
    itBug(
      'a sign-in that checked the old password just before a reset does not keep a session',
      async () => {
        const { email } = await signUp();
        const create = original(sessions, 'create');
        jest
          .spyOn(sessions, 'create')
          .mockImplementationOnce(async (...args) => {
            await authPost('forgot-password', { email }).expect(200);
            const token = tokenMailed('reset-password', email);
            await authPost('reset-password', {
              token,
              password: NEW_PASSWORD,
            }).expect(200);
            return create(...args);
          });
        const res = await signIn(email, PASSWORD);
        if (res.status === 200) {
          await getMe(dataOf<AuthResult>(res).accessToken).expect(401);
        }
      },
    );

    it('an old refresh token after the account is deleted → 401', async () => {
      const { auth, email } = await signUp();
      const phoneB = await secondSession(email);
      await deleteMe(auth.accessToken, { password: PASSWORD }).expect(200);
      expectError(await refresh(phoneB.refreshToken), 401, 'SESSION_EXPIRED');
      expectError(await refresh(auth.refreshToken), 401, 'SESSION_EXPIRED');
      expectError(await getMe(phoneB.accessToken), 401, 'SESSION_EXPIRED');
    });
  });

  // ───────────────────────── email change ─────────────────────────

  describe('email change', () => {
    it('PATCH email racing verify-email with the old link: the new address always ends unverified', async () => {
      for (let round = 0; round < 3; round++) {
        const { auth, email } = await signUp();
        const oldToken = tokenMailed('verify-email', email);
        const moved = newEmail('moved');
        const [patch, verify] = await Promise.all([
          patchMe(auth.accessToken, {
            email: moved,
            currentPassword: PASSWORD,
          }),
          authPost('verify-email', { token: oldToken }),
        ]);
        expect(patch.status).toBe(200);
        expect([200, 400]).toContain(verify.status);
        if (verify.status === 400) expectError(verify, 400, 'LINK_INVALID');
        const row = await prisma.user.findUniqueOrThrow({
          where: { id: auth.user.id },
        });
        expect(row.email).toBe(moved);
        expect(row.emailVerifiedAt).toBeNull();
        // The old link is dead now whatever the order.
        expectError(
          await authPost('verify-email', { token: oldToken }),
          400,
          'LINK_INVALID',
        );
      }
    });

    it('after the change: unverified, verify link to the new address works, notice to the old one, old links dead', async () => {
      const { auth, email } = await signUp();
      const oldVerify = tokenMailed('verify-email', email);
      await authPost('verify-email', { token: oldVerify }).expect(200);
      await authPost('forgot-password', { email }).expect(200);
      const oldReset = tokenMailed('reset-password', email);

      const moved = newEmail('moved');
      const res = await patchMe(auth.accessToken, {
        email: `  ${moved.toUpperCase()} `,
        currentPassword: PASSWORD,
      }).expect(200);
      expect(
        dataOf<{ user: { email: string; emailVerified: boolean } }>(res).user,
      ).toMatchObject({
        email: moved,
        emailVerified: false,
      });
      expect(mailsTo('email-changed', email)).toBe(1);

      // Documented: a reset link sent before the change no longer works.
      expectError(
        await authPost('reset-password', {
          token: oldReset,
          password: NEW_PASSWORD,
        }),
        400,
        'LINK_INVALID',
      );
      const newVerify = tokenMailed('verify-email', moved);
      const verified = await authPost('verify-email', {
        token: newVerify,
      }).expect(200);
      expect(
        dataOf<{ user: { emailVerified: boolean } }>(verified).user
          .emailVerified,
      ).toBe(true);

      await signIn(moved, PASSWORD).expect(200);
      expectError(await signIn(email, PASSWORD), 401, 'WRONG_CREDENTIALS');
      // The old address is free again.
      await signUp(email);
    });

    it('the same address in another case is a no-op: no password needed, still verified', async () => {
      const { auth, email } = await signUp();
      await authPost('verify-email', {
        token: tokenMailed('verify-email', email),
      }).expect(200);
      const res = await patchMe(auth.accessToken, {
        email: email.toUpperCase(),
      }).expect(200);
      expect(
        dataOf<{ user: { emailVerified: boolean } }>(res).user.emailVerified,
      ).toBe(true);
    });

    it('two users taking the same new address at once: one 200, one 409, one owner', async () => {
      const a = await signUp();
      const b = await signUp();
      const target = newEmail('wanted');
      const results = await Promise.all([
        patchMe(a.auth.accessToken, {
          email: target,
          currentPassword: PASSWORD,
        }),
        patchMe(b.auth.accessToken, {
          email: ` ${target.toUpperCase()}`,
          currentPassword: PASSWORD,
        }),
      ]);
      expect(tally(results)).toEqual({ '200 ok': 1, '409 EMAIL_IN_USE': 1 });
      for (const r of results)
        if (r.status === 409) expectError(r, 409, 'EMAIL_IN_USE');
      expect(await prisma.user.count({ where: { email: target } })).toBe(1);
    });

    it('PATCH email racing a sign-up for the same address: exactly one gets it', async () => {
      const a = await signUp();
      const target = newEmail('contested');
      const [patch, signup] = await Promise.all([
        patchMe(a.auth.accessToken, {
          email: target,
          currentPassword: PASSWORD,
        }),
        authPost('sign-up', {
          name: 'Other',
          email: target,
          password: PASSWORD,
        }),
      ]);
      expect([
        [200, 409],
        [409, 201],
      ]).toContainEqual([patch.status, signup.status]);
      if (patch.status === 409) expectError(patch, 409, 'EMAIL_IN_USE');
      if (signup.status === 409) expectError(signup, 409, 'EMAIL_IN_USE');
      expect(await prisma.user.count({ where: { email: target } })).toBe(1);
    });

    // BUG (ACCEPTED RISK, not fixing (user decision).): a verify token is tied to the user, not to the address
    // it was mailed to. "Resend verify link" reads the user (old address),
    // then a PATCH changes the email, then resend mints a token and mails it
    // to the OLD address. That token then verifies the NEW address, which its
    // holder never proved they own (and it also kills the link sent to the
    // new address). Same race on sign-up's own verify email.
    // Possible fix: store the address (or its hash) on EmailToken and require
    // it to equal the user's current email when the token is used.
    itBug(
      'a verify link mailed to the old address (resend racing PATCH) cannot verify the new address',
      async () => {
        const { auth, email } = await signUp();
        const moved = newEmail('moved');
        const issue = original(verification, 'issue');
        jest
          .spyOn(verification, 'issue')
          .mockImplementationOnce(async (user) => {
            await patchMe(auth.accessToken, {
              email: moved,
              currentPassword: PASSWORD,
            }).expect(200);
            return issue(user);
          });
        await bearer(
          http().post('/v1/auth/verify-email/resend'),
          auth.accessToken,
        ).expect(200);
        const staleToken = tokenMailed('verify-email', email);
        const res = await authPost('verify-email', { token: staleToken });
        expect(res.status).toBe(400);
        const row = await prisma.user.findUniqueOrThrow({
          where: { id: auth.user.id },
        });
        expect(row.email).toBe(moved);
        expect(row.emailVerifiedAt).toBeNull();
      },
    );

    // BUG (ACCEPTED RISK, not fixing (user decision).): forgot-password reads the user, then creates the reset
    // token. If an email change commits in between (it retires reset links,
    // but this one doesn't exist yet), the new token is mailed to the OLD
    // address and still works: whoever reads the old mailbox can set the
    // password of the account that just moved away from it.
    // Possible fix: same as above (bind the token to the address).
    itBug(
      'a reset link mailed to the old address (forgot-password racing PATCH) does not work',
      async () => {
        const { auth, email } = await signUp();
        const moved = newEmail('moved');
        const create = original(prisma.emailToken, 'create');
        jest.spyOn(prisma.emailToken, 'create').mockImplementationOnce(((
          args: Parameters<typeof create>[0],
        ) =>
          patchMe(auth.accessToken, { email: moved, currentPassword: PASSWORD })
            .expect(200)
            .then(() => create(args))) as unknown as typeof create);
        await authPost('forgot-password', { email }).expect(200);
        const staleToken = tokenMailed('reset-password', email);
        const res = await authPost('reset-password', {
          token: staleToken,
          password: NEW_PASSWORD,
        });
        expect(res.status).toBe(400);
        await signIn(moved, PASSWORD).expect(200);
      },
    );

    it('verify and reset tokens are not interchangeable', async () => {
      const { email } = await signUp();
      const verifyToken = tokenMailed('verify-email', email);
      await authPost('forgot-password', { email }).expect(200);
      const resetToken = tokenMailed('reset-password', email);
      expectError(
        await authPost('reset-password', {
          token: verifyToken,
          password: NEW_PASSWORD,
        }),
        400,
        'LINK_INVALID',
      );
      expectError(
        await authPost('verify-email', { token: resetToken }),
        400,
        'LINK_INVALID',
      );
      // Both still work for their own purpose.
      await authPost('verify-email', { token: verifyToken }).expect(200);
      await authPost('reset-password', {
        token: resetToken,
        password: NEW_PASSWORD,
      }).expect(200);
    });
  });

  // ───────────────────────── Google / Apple ─────────────────────────

  describe('social sign-in', () => {
    const google = (profile: Partial<GoogleProfile>) =>
      http()
        .post('/v1/auth/google')
        .send({ idToken: JSON.stringify(profile) });

    it('the same new Google sub 4 times at once: one user, one identity, all signed in to it', async () => {
      const sub = `${RUN}-race-${++counter}`;
      const email = newEmail('gsame');
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          google({ sub, email, emailVerified: true, name: 'Racer' }),
        ),
      );
      expect(tally(results)).toEqual({ '200 ok': 4 });
      const ids = new Set(results.map((r) => dataOf<AuthResult>(r).user.id));
      expect(ids.size).toBe(1);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(
        await prisma.authIdentity.count({ where: { providerUserId: sub } }),
      ).toBe(1);
    });

    it('email sign-up racing Google sign-in for the same address: one account, no 500', async () => {
      for (let round = 0; round < 3; round++) {
        const email = newEmail('gvs');
        const sub = `${RUN}-gvs-${++counter}`;
        const [signup, g] = await Promise.all([
          authPost('sign-up', { name: 'Typed', email, password: PASSWORD }),
          google({ sub, email, emailVerified: true }),
        ]);
        expect([
          [201, 409], // sign-up first: unverified account, Google refused to link
          [409, 200], // Google first: sign-up says the email is in use
        ]).toContainEqual([signup.status, g.status]);
        if (g.status === 409) expectError(g, 409, 'ACCOUNT_EXISTS');
        if (signup.status === 409) expectError(signup, 409, 'EMAIL_IN_USE');
        expect(await prisma.user.count({ where: { email } })).toBe(1);
      }
    });

    it('linking: only verified ↔ verified links; anything else is ACCOUNT_EXISTS and links nothing', async () => {
      // verified Google → verified password account: linked, password still works
      const v = await signUp();
      await authPost('verify-email', {
        token: tokenMailed('verify-email', v.email),
      }).expect(200);
      const sub = `${RUN}-link-${++counter}`;
      const linked = await google({
        sub,
        email: v.email,
        emailVerified: true,
      }).expect(200);
      expect(dataOf<AuthResult>(linked).user.id).toBe(v.auth.user.id);
      const me = dataOf<MeResult>(await getMe(v.auth.accessToken).expect(200));
      expect(me.signInMethods).toEqual(['password', 'google']);
      await signIn(v.email, PASSWORD).expect(200);

      // unverified Google → verified account
      const sub2 = `${RUN}-link-${++counter}`;
      const v2 = await signUp();
      await authPost('verify-email', {
        token: tokenMailed('verify-email', v2.email),
      }).expect(200);
      expectError(
        await google({ sub: sub2, email: v2.email, emailVerified: false }),
        409,
        'ACCOUNT_EXISTS',
      );
      // verified Google → unverified account
      const u = await signUp();
      expectError(
        await google({ sub: sub2, email: u.email, emailVerified: true }),
        409,
        'ACCOUNT_EXISTS',
      );
      expect(
        await prisma.authIdentity.count({ where: { providerUserId: sub2 } }),
      ).toBe(0);
    });

    // An unverified provider email used to create a brand-new account
    // holding that address, which its real owner could then never claim
    // (sign-up EMAIL_IN_USE, no reset link, their own Google ACCOUNT_EXISTS).
    // Now a new account needs the provider to have verified the email.
    it('an unverified-email Google sign-in creates no account; the real owner can then sign up', async () => {
      const victim = newEmail('victim');
      const squatter = await google({
        sub: `${RUN}-squat-${++counter}`,
        email: victim,
        emailVerified: false,
      });
      expectError(squatter, 400, 'SOCIAL_EMAIL_UNVERIFIED');
      expect(await prisma.user.count({ where: { email: victim } })).toBe(0);
      expect(
        await prisma.authIdentity.count({ where: { email: victim } }),
      ).toBe(0);
      await authPost('sign-up', {
        name: 'Real Owner',
        email: victim,
        password: PASSWORD,
      }).expect(201);
    });

    it('Apple: a missing email_verified is unverified (no account); "true" and true both count', async () => {
      const apple = (profile: Record<string, unknown>) =>
        http()
          .post('/v1/auth/apple')
          .send({ identityToken: JSON.stringify(profile) });
      const missing = newEmail('apple-missing');
      // The fake hands the profile through, so mimic what the real
      // verifier makes of each email_verified value (see its unit tests).
      const res = await apple({
        sub: `${RUN}-apple-missing-${++counter}`,
        email: missing,
        emailVerified: false,
        isPrivateEmail: false,
      });
      expectEnvelope(res, 400, 'SOCIAL_EMAIL_UNVERIFIED');
      expect(errorOf(res).message).toContain('Apple');
      expect(errorOf(res).message).not.toContain('Google');
      expect(await prisma.user.count({ where: { email: missing } })).toBe(0);
      const ok = newEmail('apple-ok');
      await apple({
        sub: `${RUN}-apple-ok-${++counter}`,
        email: ok,
        emailVerified: true,
        isPrivateEmail: false,
      }).expect(200);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { email: ok } }))
          .emailVerifiedAt,
      ).not.toBeNull();
    });

    it('an already linked identity still signs in when the provider now says unverified', async () => {
      const sub = `${RUN}-linked-${++counter}`;
      const email = newEmail('glinked');
      const first = await google({ sub, email, emailVerified: true }).expect(
        200,
      );
      const again = await google({ sub, email, emailVerified: false }).expect(
        200,
      );
      expect(dataOf<AuthResult>(again).user.id).toBe(
        dataOf<AuthResult>(first).user.id,
      );
    });
  });

  // ───────────────────────── delete account ─────────────────────────

  describe('delete account', () => {
    it('Redis down at the session check, at the password counter or at the revoke: 503 and nothing deleted', async () => {
      const { auth } = await signUp();
      const failOnce = (method: 'get' | 'eval' | 'smembers') =>
        jest
          .spyOn(redis.client, method)
          .mockRejectedValueOnce(
            new Error('connect ECONNREFUSED 127.0.0.1:6379'),
          );

      failOnce('get');
      expectError(
        await deleteMe(auth.accessToken, { password: PASSWORD }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await userCount(auth.user.id)).toBe(1);

      failOnce('eval');
      expectError(
        await deleteMe(auth.accessToken, { password: PASSWORD }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await userCount(auth.user.id)).toBe(1);

      failOnce('smembers');
      expectError(
        await deleteMe(auth.accessToken, { password: PASSWORD }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await userCount(auth.user.id)).toBe(1);
      expect(mailsTo('account-deleted', auth.user.email)).toBe(0);

      await getMe(auth.accessToken).expect(200);
      await deleteMe(auth.accessToken, { password: PASSWORD }).expect(200);
      expect(await userCount(auth.user.id)).toBe(0);
    });

    it('Apple down: deleted, retry queued with the token sealed (not in job data or logs)', async () => {
      const token = `apple-refresh-${RUN}-down-${++counter}`;
      const { sub, auth } = await socialUser(AuthProvider.APPLE, token);
      applePost.mockRejectedValue(
        Object.assign(new Error(`Request failed for ${token}`), {
          isAxiosError: true,
          response: { status: 503, data: { error: 'server_error', token } },
        }),
      );
      const logged: unknown[] = [];
      for (const level of [
        'log',
        'warn',
        'error',
        'debug',
        'verbose',
      ] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            logged.push(...args);
          });
      }
      await deleteMe(auth.accessToken, {
        provider: 'apple',
        identityToken: JSON.stringify({ sub }),
      }).expect(200);
      expect(await userCount(auth.user.id)).toBe(0);

      const jobs = (await revokeQueue.getJobs(['waiting', 'delayed'])).filter(
        (j) => j.data.userId === auth.user.id,
      );
      expect(jobs).toHaveLength(1);
      expect(JSON.stringify(jobs[0].data)).not.toContain(token);
      expect(
        crypto.openDetached(jobs[0].data.token, APPLE_REVOKE_JOB_CONTEXT),
      ).toBe(token);
      expect(
        JSON.stringify(
          logged.map((l) =>
            l instanceof Error ? `${l.message} ${l.stack}` : String(l),
          ),
        ),
      ).not.toContain(token);
      await jobs[0].remove();
    });

    it('Apple down and the retry queue down too: 503, nothing deleted', async () => {
      const token = `apple-refresh-${RUN}-both-${++counter}`;
      const { sub, auth } = await socialUser(AuthProvider.APPLE, token);
      applePost.mockRejectedValue(new Error('Apple down'));
      jest
        .spyOn(revokeQueue, 'add')
        .mockRejectedValueOnce(new Error('Redis down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'apple',
          identityToken: JSON.stringify({ sub }),
        }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await userCount(auth.user.id)).toBe(1);
      await getMe(auth.accessToken).expect(200);
    });

    // DOCUMENTS: Apple is revoked before the database transaction. If the
    // transaction then fails (Redis down at the revoke), the user keeps
    // their account but Sign in with Apple has already been disconnected.
    it('Apple revoked, then Redis fails at the session revoke: account kept, Apple already revoked', async () => {
      const token = `apple-refresh-${RUN}-half-${++counter}`;
      const { sub, auth } = await socialUser(AuthProvider.APPLE, token);
      jest
        .spyOn(redis.client, 'smembers')
        .mockRejectedValueOnce(new Error('Redis down'));
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'apple',
          identityToken: JSON.stringify({ sub }),
        }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await userCount(auth.user.id)).toBe(1);
      expect(applePost).toHaveBeenCalledTimes(1);
    });

    it('deleting twice at once: one 200, one 401, one account-deleted email', async () => {
      const { auth, email } = await signUp();
      const results = await Promise.all([
        deleteMe(auth.accessToken, { password: PASSWORD }),
        deleteMe(auth.accessToken, { password: PASSWORD }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      const loser = results.find((r) => r.status === 401)!;
      expect(['ACCOUNT_NOT_FOUND', 'SESSION_EXPIRED']).toContain(
        errorOf(loser).code,
      );
      expect(await userCount(auth.user.id)).toBe(0);
      expect(mailsTo('account-deleted', email)).toBe(1);
    });

    it('delete landing in the middle of a refresh: the refresh’s new tokens are dead', async () => {
      const { auth, email } = await signUp();
      const phoneB = await secondSession(email);
      const issue = original(sessions, 'issueRefreshToken');
      jest
        .spyOn(sessions, 'issueRefreshToken')
        .mockImplementationOnce(async (sid) => {
          await deleteMe(auth.accessToken, { password: PASSWORD }).expect(200);
          return issue(sid);
        });
      const res = await refresh(phoneB.refreshToken);
      expect(await userCount(auth.user.id)).toBe(0);
      if (res.status === 200) {
        const pair = dataOf<AuthResult>(res);
        await getMe(pair.accessToken).expect(401);
        await refresh(pair.refreshToken).expect(401);
      } else {
        expectError(res, 401, 'SESSION_EXPIRED');
      }
    });

    // DOCUMENTS (ACCEPTED RISK, not fixing (user decision).): a sign-in that checked the password just before
    // the deletion committed creates its session afterwards (after the
    // sweep). It answers 200 with the deleted user, and an orphan session
    // stays in Redis for 30 days. It can't reach any data (GET /me → 401,
    // refresh → 401), but future routes that trust req.auth.userId without
    // loading the user would see a ghost. Same root cause as the
    // password-change race above.
    it('sign-in landing just after a deletion: 200 with a session that can reach nothing', async () => {
      const { auth, email } = await signUp();
      const create = original(sessions, 'create');
      jest.spyOn(sessions, 'create').mockImplementationOnce(async (...args) => {
        await deleteMe(auth.accessToken, { password: PASSWORD }).expect(200);
        return create(...args);
      });
      const res = await signIn(email, PASSWORD);
      expect(res.status).toBe(200);
      const ghost = dataOf<AuthResult>(res);
      expect(await userCount(auth.user.id)).toBe(0);
      expectError(await getMe(ghost.accessToken), 401, 'ACCOUNT_NOT_FOUND');
      expectError(await refresh(ghost.refreshToken), 401, 'SESSION_EXPIRED');
      // Afterwards nothing can sign in to it.
      expectError(await signIn(email, PASSWORD), 401, 'WRONG_CREDENTIALS');
    });
  });

  // ───────────────────────── access tokens ─────────────────────────

  describe('access token tampering', () => {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const craft = (
      claims: Record<string, unknown>,
      opts: {
        alg?: string;
        key?: Uint8Array;
        iss?: string;
        aud?: string;
        exp?: number;
      } = {},
    ) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT(claims)
        .setProtectedHeader({ alg: opts.alg ?? 'HS256', typ: 'JWT' })
        .setIssuer(opts.iss ?? ACCESS_TOKEN_ISSUER)
        .setAudience(opts.aud ?? ACCESS_TOKEN_AUDIENCE)
        .setIssuedAt(now - 10)
        .setExpirationTime(opts.exp ?? now + 600)
        .sign(opts.key ?? secret);
    };

    it('alg none, wrong iss/aud, wrong secret, HS512, tampered payload, missing claims → 401 UNAUTHORIZED', async () => {
      const { auth } = await signUp();
      const other = await signUp();
      const { sub, sid } = JSON.parse(
        Buffer.from(auth.accessToken.split('.')[1], 'base64url').toString(),
      ) as { sub: string; sid: string };
      const claims = { sub, sid, jti: randomUUID() };
      const payload = base64url.encode(
        JSON.stringify({
          ...claims,
          iss: ACCESS_TOKEN_ISSUER,
          aud: ACCESS_TOKEN_AUDIENCE,
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      );
      const none = `${base64url.encode(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${payload}.`;
      const [h, , s] = auth.accessToken.split('.');
      const swapped = base64url.encode(
        JSON.stringify({
          ...(JSON.parse(
            Buffer.from(auth.accessToken.split('.')[1], 'base64url').toString(),
          ) as object),
          sub: other.auth.user.id,
        }),
      );
      const bad = [
        none,
        `${h}.${swapped}.${s}`,
        await craft(claims, { iss: 'someone-else' }),
        await craft(claims, { aud: 'another-app' }),
        await craft(claims, { key: new TextEncoder().encode('x'.repeat(48)) }),
        await craft(claims, { alg: 'HS512' }),
        await craft({ sub, sid }), // no jti
        await craft({ sid, jti: randomUUID() }), // no sub
        `${auth.accessToken}x`,
        auth.accessToken.split('.').slice(0, 2).join('.'),
        'a.b.c',
      ];
      for (const token of bad) {
        expectError(await getMe(token), 401, 'UNAUTHORIZED');
      }
      // Two tokens, or a lone "Bearer": malformed header.
      expectError(
        await http()
          .get('/v1/me')
          .set(
            'Authorization',
            `Bearer ${auth.accessToken} ${auth.accessToken}`,
          ),
        401,
        'UNAUTHORIZED',
      );
      expectError(
        await http().get('/v1/me').set('Authorization', 'Bearer'),
        401,
        'UNAUTHORIZED',
      );
      expectError(
        await http().get('/v1/me').set('Authorization', auth.accessToken),
        401,
        'UNAUTHORIZED',
      );
      // The real one still works.
      await getMe(auth.accessToken).expect(200);
    });

    it('expired → 401 SESSION_EXPIRED; a validly signed token pairing one user with another user’s session → 401', async () => {
      const a = await signUp();
      const b = await signUp();
      const aClaims = JSON.parse(
        Buffer.from(a.auth.accessToken.split('.')[1], 'base64url').toString(),
      ) as { sub: string; sid: string };
      const bClaims = JSON.parse(
        Buffer.from(b.auth.accessToken.split('.')[1], 'base64url').toString(),
      ) as { sub: string; sid: string };
      expectError(
        await getMe(
          await craft(
            { sub: aClaims.sub, sid: aClaims.sid, jti: randomUUID() },
            { exp: Math.floor(Date.now() / 1000) - 5 },
          ),
        ),
        401,
        'SESSION_EXPIRED',
      );
      const mixed = await app
        .get(AccessTokenService)
        .sign({ userId: aClaims.sub, sessionId: bClaims.sid });
      expectError(await getMe(mixed.accessToken), 401, 'SESSION_EXPIRED');
    });
  });

  // ───────────────────────── input ─────────────────────────

  describe('input validation and envelopes', () => {
    it('NFC: a password typed decomposed signs in when typed composed (and back)', async () => {
      const composed = 'Ẹ̀kọ́ àárọ̀ dára o 7'.normalize('NFC');
      const decomposed = composed.normalize('NFD');
      expect(decomposed).not.toBe(composed);
      const email = newEmail('nfc');
      await authPost('sign-up', {
        name: 'Ẹniọlá',
        email,
        password: decomposed,
      }).expect(201);
      await signIn(email, composed).expect(200);
      await signIn(email, decomposed).expect(200);
    });

    it('bcrypt 72-byte limit: longer is refused at sign-up, never silently cut at sign-in', async () => {
      const tooLong = 'é'.repeat(37); // 37 characters, 74 bytes
      const res = await authPost('sign-up', {
        name: 'Long',
        email: newEmail('long'),
        password: tooLong,
      });
      expectEnvelope(res, 400, 'WEAK_PASSWORD');
      expect(errorOf(res).message).toBe(
        'That password is too long. Please use a shorter one.',
      );

      const exactly72 = 'quiet morning bread and tea by the window '.padEnd(
        72,
        'z',
      );
      expect(Buffer.byteLength(exactly72)).toBe(72);
      const email = newEmail('max');
      await authPost('sign-up', {
        name: 'Max',
        email,
        password: exactly72,
      }).expect(201);
      await signIn(email, exactly72).expect(200);
      // Same first 72 bytes plus more: bcrypt would ignore the rest; we don't.
      expectError(
        await signIn(email, `${exactly72}extra`),
        401,
        'WRONG_CREDENTIALS',
      );
      expectError(
        await signIn(email, exactly72.slice(0, 71)),
        401,
        'WRONG_CREDENTIALS',
      );
      // Absurdly long input is a validation error, not a bcrypt call.
      expectEnvelope(
        await signIn(email, 'p'.repeat(1001)),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('emails are trimmed and lower-cased everywhere', async () => {
      const email = newEmail('case');
      const res = await authPost('sign-up', {
        name: 'Case',
        email: `  ${email.toUpperCase()}\t`,
        password: PASSWORD,
      }).expect(201);
      expect(dataOf<AuthResult>(res).user.email).toBe(email);
      await signIn(` ${email.toUpperCase()} `, PASSWORD).expect(200);
      expectError(
        await authPost('sign-up', {
          name: 'Again',
          email: email.replace(/^./, (c) => c.toUpperCase()),
          password: PASSWORD,
        }),
        409,
        'EMAIL_IN_USE',
      );
    });

    it('unknown fields are ignored: no self-verifying, no chosen id, no prototype tricks', async () => {
      const email = newEmail('extra');
      const chosenId = randomUUID();
      const raw = `{"name":"Extra","email":"${email}","password":"${PASSWORD}","emailVerified":true,"emailVerifiedAt":"2020-01-01T00:00:00Z","id":"${chosenId}","passwordHash":"x","role":"ADMIN","__proto__":{"isAdmin":true},"constructor":{"prototype":{"polluted":true}}}`;
      const res = await http()
        .post('/v1/auth/sign-up')
        .set('X-Forwarded-For', nextIp())
        .set('Content-Type', 'application/json')
        .send(raw)
        .expect(201);
      const user = dataOf<AuthResult>(res).user;
      expect(user.emailVerified).toBe(false);
      expect(user.id).not.toBe(chosenId);
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      await signIn(email, PASSWORD).expect(200);

      const patched = await patchMe(dataOf<AuthResult>(res).accessToken, {
        name: 'Renamed',
        emailVerified: true,
        joinedAt: '2000-01-01T00:00:00Z',
        id: chosenId,
      }).expect(200);
      expect(
        dataOf<{ user: { name: string; emailVerified: boolean; id: string } }>(
          patched,
        ).user,
      ).toMatchObject({
        name: 'Renamed',
        emailVerified: false,
        id: user.id,
      });
      expectEnvelope(
        await patchMe(dataOf<AuthResult>(res).accessToken, {
          emailVerified: true,
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('wrong types and odd bodies are 400 VALIDATION_FAILED, never 500', async () => {
      const { auth } = await signUp();
      const t = auth.accessToken;
      const cases: [string, () => request.Test][] = [
        [
          'sign-up email array',
          () =>
            authPost('sign-up', {
              name: 'A',
              email: ['a@b.test'],
              password: PASSWORD,
            }),
        ],
        [
          'sign-up password number',
          () =>
            authPost('sign-up', {
              name: 'A',
              email: newEmail(),
              password: 123456789,
            }),
        ],
        [
          'sign-up name object',
          () =>
            authPost('sign-up', {
              name: { first: 'A' },
              email: newEmail(),
              password: PASSWORD,
            }),
        ],
        [
          'sign-up name spaces',
          () =>
            authPost('sign-up', {
              name: '   ',
              email: newEmail(),
              password: PASSWORD,
            }),
        ],
        [
          'sign-up bad email',
          () =>
            authPost('sign-up', {
              name: 'A',
              email: 'not-an-email',
              password: PASSWORD,
            }),
        ],
        [
          'sign-in null password',
          () => authPost('sign-in', { email: newEmail(), password: null }),
        ],
        ['sign-in empty', () => authPost('sign-in', {})],
        ['refresh number', () => authPost('refresh', { refreshToken: 12345 })],
        [
          'refresh huge',
          () => authPost('refresh', { refreshToken: 'r'.repeat(5000) }),
        ],
        [
          'verify object',
          () => authPost('verify-email', { token: { $ne: null } }),
        ],
        [
          'reset array',
          () =>
            authPost('reset-password', { token: ['x'], password: PASSWORD }),
        ],
        [
          'google number',
          () => http().post('/v1/auth/google').send({ idToken: 42 }),
        ],
        [
          'apple empty',
          () => http().post('/v1/auth/apple').send({ identityToken: '' }),
        ],
        ['patch campus number', () => patchMe(t, { campus: 7 })],
        [
          'patch timezone bogus',
          () => patchMe(t, { timezone: 'Mars/Olympus_Mons' }),
        ],
        ['patch nothing', () => patchMe(t, {})],
        [
          'patch provider without token',
          () => patchMe(t, { email: newEmail(), provider: 'google' }),
        ],
        [
          'password numbers',
          () =>
            bearer(http().post('/v1/me/password'), t).send({
              currentPassword: 1,
              newPassword: 2,
            }),
        ],
        [
          'delete provider unknown',
          () => deleteMe(t, { provider: 'facebook', idToken: 'x' }),
        ],
        ['delete google no token', () => deleteMe(t, { provider: 'google' })],
        ['delete array body', () => deleteMe(t, [])],
      ];
      for (const [name, send] of cases) {
        const res = await send();
        expect({ name, status: res.status }).toEqual({ name, status: 400 });
        expectEnvelope(res, 400, 'VALIDATION_FAILED');
      }
      // Nothing above touched the account.
      await getMe(t).expect(200);
      await signIn(auth.user.email, PASSWORD).expect(200);
    });

    it('malformed JSON, a JSON string body and an oversized body get the error envelope', async () => {
      const malformed = await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .set('Content-Type', 'application/json')
        .send('{"email": "a@b.test", "password": ');
      expect(malformed.status).toBe(400);
      expectEnvelope(malformed, 400, errorOf(malformed)?.code);

      const scalar = await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .set('Content-Type', 'application/json')
        .send('"just a string"');
      expect(scalar.status).toBe(400);
      expectEnvelope(scalar, 400, errorOf(scalar)?.code);
    });

    // FIXED: a body over Express's 100 KB JSON limit was answered 500
    // INTERNAL (logged as an error and sent to Sentry). body-parser's
    // PayloadTooLargeError is not an HttpException; HttpExceptionFilter now
    // maps errors carrying body-parser's `type` or a 4xx `status` first.
    it('an oversized body is 413 PAYLOAD_TOO_LARGE, not 500, and is not logged as an error', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const huge = await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .send({ email: newEmail(), password: 'x'.repeat(300_000) });
      expectError(huge, 413, 'PAYLOAD_TOO_LARGE');
      expect(error).not.toHaveBeenCalled();
    });

    it('unknown routes and wrong methods get the envelope; no stack or internals anywhere', async () => {
      expectEnvelope(await http().get('/v1/auth/nope'), 404, 'NOT_FOUND');
      expectEnvelope(await http().get('/v1/auth/sign-in'), 404, 'NOT_FOUND');
      const { auth } = await signUp();
      const me = await getMe(auth.accessToken).expect(200);
      const text = JSON.stringify(me.body);
      for (const secret of [
        'passwordHash',
        'dekWrapped',
        'appleRefreshTokenEnc',
        '$2b$',
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });

  // ───────────────────────── logs ─────────────────────────

  describe('logs', () => {
    it('a whole account lifecycle logs no passwords, tokens or email bodies', async () => {
      const logged: string[] = [];
      const capture = (...args: unknown[]) => {
        for (const a of args) {
          logged.push(
            a instanceof Error
              ? `${a.message}\n${a.stack}`
              : typeof a === 'string'
                ? a
                : JSON.stringify(a),
          );
        }
      };
      for (const level of [
        'log',
        'warn',
        'error',
        'debug',
        'verbose',
        'fatal',
      ] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation(capture);
        jest.spyOn(Logger, level).mockImplementation(capture);
      }
      for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
        jest.spyOn(console, level).mockImplementation(capture);
      }
      const secrets: string[] = [PASSWORD, NEW_PASSWORD, WRONG];

      const email = newEmail('logs');
      const up = dataOf<AuthResult>(
        await authPost('sign-up', {
          name: 'Logger',
          email,
          password: PASSWORD,
        }).expect(201),
      );
      secrets.push(up.accessToken, up.refreshToken);
      const verifyToken = tokenMailed('verify-email', email);
      secrets.push(verifyToken);
      await signIn(email, WRONG).expect(401);
      const r1 = dataOf<AuthResult>(await refresh(up.refreshToken).expect(200));
      secrets.push(r1.accessToken, r1.refreshToken);
      await refresh(up.refreshToken).expect(401); // replay → warning logged
      const s2 = await secondSession(email);
      secrets.push(s2.accessToken, s2.refreshToken);
      await authPost('verify-email', { token: verifyToken }).expect(200);
      await authPost('forgot-password', { email }).expect(200);
      const resetToken = tokenMailed('reset-password', email);
      secrets.push(resetToken);
      // Failing mail queue → error log path.
      mailSpy.mockRejectedValueOnce(new Error('queue down'));
      await authPost('forgot-password', { email }).expect(200);
      await authPost('reset-password', {
        token: resetToken,
        password: NEW_PASSWORD,
      }).expect(200);
      const s3 = await secondSession(email, NEW_PASSWORD);
      secrets.push(s3.accessToken, s3.refreshToken);
      await changePassword(s3.accessToken, WRONG).expect(400);
      await changePassword(s3.accessToken, NEW_PASSWORD, PASSWORD).expect(200);
      const moved = newEmail('logs-moved');
      await patchMe(s3.accessToken, {
        email: moved,
        currentPassword: PASSWORD,
      }).expect(200);
      secrets.push(tokenMailed('verify-email', moved));
      await deleteMe(s3.accessToken, { password: PASSWORD }).expect(200);

      // Let the worker render and "send" everything queued.
      await transport.waitFor(
        (e) => e.to === moved && /deleted/i.test(e.subject),
      );
      const bodies = transport.sent
        .filter((e) => e.to === email || e.to === moved)
        .map((e) => e.text);
      expect(bodies.length).toBeGreaterThan(3);

      const all = logged.join('\n');
      expect(all.length).toBeGreaterThan(0);
      for (const secret of secrets) {
        expect(all.includes(secret) ? secret : 'absent').toBe('absent');
      }
      for (const body of bodies) {
        // A long line of each body (greeting lines are too generic to check).
        const line = body.split('\n').sort((a, b) => b.length - a.length)[0];
        expect(all.includes(line) ? line : 'absent').toBe('absent');
      }
      expect(all).not.toMatch(/lambapp:\/\/\S*token=/);
      expect(all).not.toMatch(/\$2[aby]\$\d\d\$/);
    });
  });
});

// ───────────────────────── Redis completely down ─────────────────────────

describe('Phase 2 with Redis down (e2e)', () => {
  let app: INestApplication<App>;
  let deadRedis: Redis;
  let prisma: PrismaService;
  let crypto: CryptoService;
  let token: string;
  let userId: string;
  const email = `down-${Date.now()}${DOMAIN}`;
  const resetToken = `reset-${randomUUID()}`;

  const http = () => request(app.getHttpServer());
  const bearer = (req: request.Test) =>
    req.set('Authorization', `Bearer ${token}`);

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
    app = await buildApp({
      customize: (b) => {
        b.overrideProvider(RedisService).useValue({
          client: deadRedis,
          ping: () => Promise.reject(new Error('redis down')),
        });
      },
    });
    prisma = app.get(PrismaService);
    crypto = app.get(CryptoService);
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    const user = await prisma.user.create({
      data: newUserData(crypto, {
        email,
        name: 'Down',
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    userId = user.id;
    await prisma.emailToken.create({
      data: {
        userId,
        type: EmailTokenType.RESET_PASSWORD,
        tokenHash: sha256(resetToken),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    // A well-formed token; its session can't be checked while Redis is down.
    token = (
      await app
        .get(AccessTokenService)
        .sign({ userId, sessionId: randomUUID() })
    ).accessToken;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma?.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await app?.close();
  });

  it('every auth and account route answers 503 AUTH_UNAVAILABLE (never 500)', async () => {
    const google = JSON.stringify({
      sub: `${RUN}-down-g`,
      email: `g-${email}`,
      emailVerified: true,
    });
    const apple = JSON.stringify({
      sub: `${RUN}-down-a`,
      email: `a-${email}`,
      emailVerified: true,
    });
    const routes: [string, () => request.Test][] = [
      [
        'sign-in',
        () =>
          http().post('/v1/auth/sign-in').send({ email, password: PASSWORD }),
      ],
      [
        'refresh',
        () =>
          http()
            .post('/v1/auth/refresh')
            .send({ refreshToken: 'x'.repeat(43) }),
      ],
      [
        'forgot-password',
        () => http().post('/v1/auth/forgot-password').send({ email }),
      ],
      [
        'reset-password',
        () =>
          http()
            .post('/v1/auth/reset-password')
            .send({ token: resetToken, password: NEW_PASSWORD }),
      ],
      [
        'google',
        () => http().post('/v1/auth/google').send({ idToken: google }),
      ],
      [
        'apple',
        () => http().post('/v1/auth/apple').send({ identityToken: apple }),
      ],
      ['sign-out', () => bearer(http().post('/v1/auth/sign-out'))],
      ['resend', () => bearer(http().post('/v1/auth/verify-email/resend'))],
      ['GET /me', () => bearer(http().get('/v1/me'))],
      ['PATCH /me', () => bearer(http().patch('/v1/me')).send({ name: 'X' })],
      [
        'POST /me/password',
        () =>
          bearer(http().post('/v1/me/password')).send({
            currentPassword: PASSWORD,
            newPassword: NEW_PASSWORD,
          }),
      ],
      [
        'DELETE /me',
        () => bearer(http().delete('/v1/me')).send({ password: PASSWORD }),
      ],
    ];
    for (const [name, send] of routes) {
      const res = await send();
      expect({ name, status: res.status, code: errorOf(res)?.code }).toEqual({
        name,
        status: 503,
        code: 'AUTH_UNAVAILABLE',
      });
      expectError(res, 503, 'AUTH_UNAVAILABLE');
    }
    // The reset rolled back: old password unchanged, the link still unused.
    const row = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.name).toBe('Down');
    const link = await prisma.emailToken.findUniqueOrThrow({
      where: { tokenHash: sha256(resetToken) },
    });
    expect(link.usedAt).toBeNull();
    expect(await userCountBy(prisma, userId)).toBe(1);
  });

  it('verify-email needs no Redis: it still works (or says LINK_INVALID), never 500', async () => {
    const res = await http()
      .post('/v1/auth/verify-email')
      .send({ token: 'no-such-token' });
    expectError(res, 400, 'LINK_INVALID');
  });

  // BUG (ACCEPTED RISK, not fixing (user decision).): sign-up creates the user row first and only then the
  // Redis session. With Redis down it answers 503 ("try again"), but the
  // account already exists: trying again says "Email already in use", no
  // welcome or verify email was sent, and the user must work out that they
  // should sign in. Possible fix: check Redis before inserting the user, or
  // delete the new user if the session can't be started.
  itBug(
    'sign-up during an outage leaves no half-made account behind',
    async () => {
      const fresh = `fresh-${Date.now()}${DOMAIN}`;
      const res = await http()
        .post('/v1/auth/sign-up')
        .send({ name: 'Fresh', email: fresh, password: PASSWORD });
      expectError(res, 503, 'AUTH_UNAVAILABLE');
      expect(await prisma.user.count({ where: { email: fresh } })).toBe(0);
    },
  );
});

function userCountBy(prisma: PrismaService, id: string): Promise<number> {
  return prisma.user.count({ where: { id } });
}

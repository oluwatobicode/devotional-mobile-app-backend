import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { AuthProvider } from '../src/generated/prisma/client';
import { MailWorkerModule } from '../src/mail/mail.processor';
import { MAIL_QUEUE } from '../src/mail/mail.queue';
import { MailService } from '../src/mail/mail.service';
import {
  findLink,
  LogTransport,
  MAIL_TRANSPORT,
  type SentEmail,
} from '../src/mail/mail.transport';
import { maskEmail } from '../src/mail/templates/layout';
import {
  REDIS_KEYS,
  CHANGE_PASSWORD_LOCK_SEC,
} from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from '../src/modules/auth/google-auth.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AppUser, AuthResult, MeResult } from '../src/types/auth.types';

/**
 * Block 2.6: GET / PATCH /me and change password. The real `mail` queue
 * with the worker's processor in this process and the log transport in
 * place of Resend, so links are read out of the emails as a user would.
 */

// bcrypt (cost 12) on every sign-up / sign-in / change.
jest.setTimeout(60_000);

const DOMAIN = '@account-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const NEW_PASSWORD = 'evening psalms by lamplight 3';
const SUBJECT = {
  verify: 'Confirm your email for Lamba',
  emailChanged: 'Your Lamba email was changed',
  passwordChanged: 'Your Lamba password was changed',
};
/** The app's User keys (lamb-app/src/stores/auth.ts). */
const USER_KEYS = ['email', 'emailVerified', 'id', 'joinedAt', 'name'];

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let ipCounter = 0;
/** A fresh client IP per call, so per-IP limits on sign-in never interfere. */
const nextIp = () =>
  `10.26.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

/** Google sign-in with fake ID tokens: the token is the profile as JSON. */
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
const googleToken = (sub: string) =>
  JSON.stringify({ sub, emailVerified: true });

function tokenIn(email: SentEmail): string {
  const link = findLink(email, 'lambapp://');
  expect(link).toBeDefined();
  const token = new URL(link!).searchParams.get('token');
  expect(token).toBeTruthy();
  return token!;
}

describe('Account: /me (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let transport: LogTransport;
  let queue: Queue;
  let emailCounter = 0;

  const http = () => request(app.getHttpServer());
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++emailCounter}${DOMAIN}`;
  const auth = (req: request.Test, token?: string) =>
    token ? req.set('Authorization', `Bearer ${token}`) : req;

  const getMe = (token?: string) => auth(http().get('/v1/me'), token);
  const patchMe = (token: string | undefined, body: unknown) =>
    auth(http().patch('/v1/me'), token).send(body as object);
  const changePassword = (
    token: string | undefined,
    currentPassword: unknown,
    newPassword: unknown,
  ) =>
    auth(http().post('/v1/me/password'), token).send({
      currentPassword,
      newPassword,
    });
  const authPost = (path: string, body: object) =>
    http().post(`/v1/auth/${path}`).set('X-Forwarded-For', nextIp()).send(body);
  const signIn = (email: string, password: string) =>
    authPost('sign-in', { email, password });

  const waitForEmail = (to: string, subject: string) =>
    transport.waitFor((e) => e.to === to && e.subject === subject);
  const sentTo = (to: string) => transport.sent.filter((e) => e.to === to);

  async function drainQueue(): Promise<void> {
    await waitUntil(async () => {
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'prioritized',
      );
      return Object.values(counts).every((n) => n === 0);
    });
  }

  /** Signs up a new user; returns the auth result and the sign-up verify token. */
  async function newUser(name = 'Treasure Odetokun') {
    const email = newEmail();
    const res = await authPost('sign-up', {
      name,
      email,
      password: PASSWORD,
    }).expect(201);
    const verifyToken = tokenIn(await waitForEmail(email, SUBJECT.verify));
    const result = dataOf<AuthResult>(res);
    return { email, auth: result, token: result.accessToken, verifyToken };
  }

  /** A Google / Apple-only account (no password) with a session. */
  async function socialOnlyUser(): Promise<AuthResult & { googleSub: string }> {
    const googleSub = newEmail('g');
    const id = randomUUID();
    const { wrapped } = app.get(CryptoService).createUserKey(id);
    const user = await prisma.user.create({
      data: {
        id,
        email: newEmail('social'),
        name: 'Ada Social',
        emailVerifiedAt: new Date(),
        dekWrapped: Uint8Array.from(wrapped),
        identities: {
          create: [
            { provider: AuthProvider.GOOGLE, providerUserId: googleSub },
            { provider: AuthProvider.APPLE, providerUserId: newEmail('a') },
          ],
        },
      },
    });
    const result = await app.get(AuthService).startSession(user, {});
    return { ...result, googleSub };
  }

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, MailWorkerModule],
    })
      .overrideProvider(GoogleAuthService)
      .useValue(new FakeGoogle())
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    transport = app.get<LogTransport>(MAIL_TRANSPORT);
    queue = app.get<Queue>(getQueueToken(MAIL_QUEUE));
    await queue.obliterate({ force: true });
    await cleanUsers();
  });

  afterAll(async () => {
    await cleanUsers();
    await queue?.obliterate({ force: true });
    await redis?.client.flushdb();
    await app?.close();
  });

  afterEach(() => jest.restoreAllMocks());

  describe('GET /me', () => {
    it('returns the app User exactly, plus signInMethods beside it', async () => {
      const { email, auth: signUp, token } = await newUser();
      const res = await getMe(token).expect(200);
      const me = dataOf<MeResult>(res);
      expect(Object.keys(res.body as object)).toEqual(['data']);
      expect(Object.keys(me).sort()).toEqual(['signInMethods', 'user']);
      // No campus key at all when unset, and nothing else inside `user`.
      expect(Object.keys(me.user).sort()).toEqual(USER_KEYS);
      expect(me.user).toEqual(signUp.user);
      expect(me.user).toEqual({
        id: signUp.user.id,
        name: 'Treasure Odetokun',
        email,
        emailVerified: false,
        joinedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      });
      expect(me.signInMethods).toEqual(['password']);

      await patchMe(token, { campus: 'CCI Lekki' }).expect(200);
      const withCampus = dataOf<MeResult>(await getMe(token).expect(200));
      expect(Object.keys(withCampus.user).sort()).toEqual(
        [...USER_KEYS, 'campus'].sort(),
      );
      expect(withCampus.user.campus).toBe('CCI Lekki');
    });

    it('lists Google and Apple for a social-only account', async () => {
      const social = await socialOnlyUser();
      const me = dataOf<MeResult>(await getMe(social.accessToken).expect(200));
      expect(me.signInMethods).toEqual(['google', 'apple']);
    });

    it('needs a session', async () => {
      const res = await getMe().expect(401);
      expect(errorOf(res).code).toBe('UNAUTHORIZED');
      await patchMe(undefined, { name: 'X' }).expect(401);
      await changePassword(undefined, PASSWORD, NEW_PASSWORD).expect(401);
      await getMe('not-a-token').expect(401);
    });
  });

  describe('PATCH /me', () => {
    it('updates each field and returns { user }', async () => {
      const { auth: signUp, token } = await newUser();
      const id = signUp.user.id;

      let res = await patchMe(token, { name: '  Ada Lovelace  ' }).expect(200);
      expect(Object.keys(dataOf<object>(res))).toEqual(['user']);
      expect(dataOf<{ user: AppUser }>(res).user).toEqual({
        ...signUp.user,
        name: 'Ada Lovelace',
      });

      res = await patchMe(token, { campus: '  CCI Ikeja ' }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user.campus).toBe('CCI Ikeja');

      // The app clears the campus by sending "" (and null works too).
      res = await patchMe(token, { campus: '' }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).not.toHaveProperty('campus');
      await patchMe(token, { campus: 'CCI Lekki' }).expect(200);
      res = await patchMe(token, { campus: null }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).not.toHaveProperty('campus');
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id },
          select: { campus: true },
        }),
      ).toEqual({ campus: null });

      // Time zone isn't part of the app's User: stored, canonical spelling.
      res = await patchMe(token, { timezone: 'europe/london' }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).not.toHaveProperty(
        'timezone',
      );
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id },
          select: { timezone: true, name: true },
        }),
      ).toEqual({ timezone: 'Europe/London', name: 'Ada Lovelace' });

      // The whole form at once, as the app's Edit profile screen sends it.
      res = await patchMe(token, {
        name: 'Ada',
        email: signUp.user.email,
        campus: 'CCI Lekki',
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toEqual({
        ...signUp.user,
        name: 'Ada',
        campus: 'CCI Lekki',
      });
    });

    it('refuses bad input with a friendly 400 and changes nothing', async () => {
      const { auth: signUp, token } = await newUser();
      const cases: [unknown, string][] = [
        [{}, 'There’s nothing to save.'],
        [{ emailVerified: true }, 'There’s nothing to save.'],
        [{ name: '   ' }, 'Please add your name.'],
        [
          { name: 'x'.repeat(81) },
          'That name is too long. Please use a shorter one.',
        ],
        [{ email: 'not-an-email' }, 'Please enter a valid email address.'],
        [
          { timezone: 'Mars/Olympus' },
          'We don’t recognise that time zone. Please check your phone’s settings.',
        ],
        [{ campus: 42 }, 'Please choose your campus again.'],
      ];
      for (const [body, message] of cases) {
        const res = await patchMe(token, body).expect(400);
        expect(res.body).toEqual({
          error: { code: 'VALIDATION_FAILED', message },
        });
      }
      const me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user).toEqual(signUp.user);
    });
  });

  describe('email change', () => {
    it('re-verifies the new address and tells the old one', async () => {
      const {
        email: oldEmail,
        auth: signUp,
        token,
        verifyToken,
      } = await newUser();
      // Verified before the change, so we can see it flip back.
      await authPost('verify-email', { token: verifyToken }).expect(200);
      transport.clear();

      const typed = `  New-${Date.now()}${DOMAIN.toUpperCase()} `;
      const newAddress = typed.trim().toLowerCase();
      const res = await patchMe(token, {
        email: typed,
        currentPassword: PASSWORD,
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toEqual({
        ...signUp.user,
        email: newAddress,
        emailVerified: false,
      });

      // The old address gets the notice, with the new address masked.
      const notice = await waitForEmail(oldEmail, SUBJECT.emailChanged);
      expect(notice.text).toContain(maskEmail(newAddress));
      expect(notice.text).not.toContain(newAddress);
      // The new address gets a verify link; the old address doesn't.
      const newToken = tokenIn(await waitForEmail(newAddress, SUBJECT.verify));
      await drainQueue();
      expect(sentTo(oldEmail).map((e) => e.subject)).toEqual([
        SUBJECT.emailChanged,
      ]);
      expect(sentTo(newAddress).map((e) => e.subject)).toEqual([
        SUBJECT.verify,
      ]);

      // The old (already used) sign-up link stays dead.
      await authPost('verify-email', { token: verifyToken }).expect(400);

      // Unverified until the new link is opened.
      let me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user.emailVerified).toBe(false);
      const verified = await authPost('verify-email', {
        token: newToken,
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(verified).user).toMatchObject({
        email: newAddress,
        emailVerified: true,
      });
      me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user.emailVerified).toBe(true);

      // Sign in with the new address works; the old one doesn't.
      await signIn(newAddress, PASSWORD).expect(200);
      const old = await signIn(oldEmail, PASSWORD).expect(401);
      expect(errorOf(old).message).toBe('Wrong email or password');
    });

    it('retires an unused verify link sent to the old address', async () => {
      const { token, verifyToken } = await newUser();
      const newAddress = newEmail('moved');
      await patchMe(token, {
        email: newAddress,
        currentPassword: PASSWORD,
      }).expect(200);
      await waitForEmail(newAddress, SUBJECT.verify);

      const res = await authPost('verify-email', {
        token: verifyToken,
      }).expect(400);
      expect(errorOf(res).code).toBe('LINK_INVALID');
      const me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user).toMatchObject({
        email: newAddress,
        emailVerified: false,
      });
    });

    it('keeps a linked identity’s own email', async () => {
      const social = await socialOnlyUser();
      const before = await prisma.authIdentity.findMany({
        where: { userId: social.user.id },
        orderBy: { provider: 'asc' },
      });
      const newAddress = newEmail('social-moved');
      await patchMe(social.accessToken, {
        email: newAddress,
        provider: 'google',
        idToken: googleToken(social.googleSub),
      }).expect(200);
      const after = await prisma.authIdentity.findMany({
        where: { userId: social.user.id },
        orderBy: { provider: 'asc' },
      });
      expect(after).toEqual(before);
    });

    it('refuses an address in use (any case) with the app’s message', async () => {
      const a = await newUser();
      const b = await newUser();
      transport.clear();
      const res = await patchMe(b.token, {
        email: a.email.toUpperCase(),
        name: 'Changed',
        currentPassword: PASSWORD,
      }).expect(409);
      expect(res.body).toEqual({
        error: { code: 'EMAIL_IN_USE', message: 'Email already in use' },
      });
      // Nothing changed, nothing sent.
      const me = dataOf<MeResult>(await getMe(b.token).expect(200));
      expect(me.user).toEqual(b.auth.user);
      await drainQueue();
      expect(sentTo(a.email)).toEqual([]);
      expect(sentTo(b.email)).toEqual([]);
    });

    it('two users racing for the same new address: exactly one wins', async () => {
      const a = await newUser();
      const b = await newUser();
      const target = newEmail('wanted');
      const results = await Promise.all([
        patchMe(a.token, { email: target, currentPassword: PASSWORD }),
        patchMe(b.token, { email: target, currentPassword: PASSWORD }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(errorOf(loser).message).toBe('Email already in use');
      expect(await prisma.user.count({ where: { email: target } })).toBe(1);
    });

    it('the same email (any case) is a no-op that sends nothing', async () => {
      const { email, token, verifyToken } = await newUser();
      await authPost('verify-email', { token: verifyToken }).expect(200);
      await drainQueue();
      transport.clear();

      const res = await patchMe(token, {
        email: ` ${email.toUpperCase()} `,
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toMatchObject({
        email,
        emailVerified: true,
      });
      await drainQueue();
      expect(sentTo(email)).toEqual([]);
    });

    it('a mail outage does not fail the change', async () => {
      const { token } = await newUser();
      jest
        .spyOn(app.get(MailService), 'send')
        .mockRejectedValue(new Error('queue is down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const newAddress = newEmail('outage');
      const res = await patchMe(token, {
        email: newAddress,
        currentPassword: PASSWORD,
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toMatchObject({
        email: newAddress,
        emailVerified: false,
      });
    });
  });

  describe('email change confirmation', () => {
    const failuresOf = async (userId: string) =>
      Number(await redis.client.get(REDIS_KEYS.changePasswordFails(userId))) ||
      0;

    it('a password account must send currentPassword: missing is 400 and changes nothing', async () => {
      const { auth: signUp, token } = await newUser();
      transport.clear();
      const res = await patchMe(token, {
        email: newEmail('unconfirmed'),
        name: 'Also not saved',
      }).expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'CURRENT_PASSWORD_REQUIRED',
          message: 'Please enter your current password to change your email.',
        },
      });
      // A provider sign-in is no substitute for the password.
      const viaGoogle = await patchMe(token, {
        email: newEmail('unconfirmed'),
        provider: 'google',
        idToken: googleToken('whoever'),
      }).expect(400);
      expect(errorOf(viaGoogle).code).toBe('CURRENT_PASSWORD_REQUIRED');

      const me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user).toEqual(signUp.user);
      await drainQueue();
      expect(transport.sent).toEqual([]);
    });

    it('checks the password before saying an address is taken', async () => {
      const a = await newUser();
      const b = await newUser();
      const res = await patchMe(b.token, { email: a.email }).expect(400);
      expect(errorOf(res).code).toBe('CURRENT_PASSWORD_REQUIRED');
    });

    it('a wrong password is 400 WRONG_PASSWORD, counted on the shared counter, and keeps the session', async () => {
      const { auth: signUp, token } = await newUser();
      const res = await patchMe(token, {
        email: newEmail('wrong'),
        currentPassword: 'not my password',
      }).expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'WRONG_PASSWORD',
          message: "That isn't your current password",
        },
      });
      expect(await failuresOf(signUp.user.id)).toBe(1);
      // The same counter as change password.
      await changePassword(token, 'another guess', NEW_PASSWORD).expect(400);
      expect(await failuresOf(signUp.user.id)).toBe(2);
      const me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user.email).toBe(signUp.user.email);
    });

    it('pauses after 5 wrong passwords across email change and change password (429), even with the right one', async () => {
      const { auth: signUp, token } = await newUser();
      for (let i = 0; i < 3; i++) {
        await patchMe(token, {
          email: newEmail('guess'),
          currentPassword: `guess ${i}`,
        }).expect(400);
      }
      for (let i = 3; i < 5; i++) {
        await changePassword(token, `guess ${i}`, NEW_PASSWORD).expect(400);
      }
      const res = await patchMe(token, {
        email: newEmail('locked'),
        currentPassword: PASSWORD,
      }).expect(429);
      expect(errorOf(res).code).toBe('TOO_MANY_ATTEMPTS');
      expect(errorOf(res).message).toMatch(/wait 15 minutes/);
      const ttl = await redis.client.ttl(
        REDIS_KEYS.changePasswordFails(signUp.user.id),
      );
      expect(ttl).toBeGreaterThan(CHANGE_PASSWORD_LOCK_SEC - 60);
      // Other fields still save while paused; the email doesn't change.
      await patchMe(token, { name: 'Still allowed' }).expect(200);
      const me = dataOf<MeResult>(await getMe(token).expect(200));
      expect(me.user).toMatchObject({
        email: signUp.user.email,
        name: 'Still allowed',
      });
    });

    it('parallel wrong passwords can’t get past the 5 tries', async () => {
      const { auth: signUp, token } = await newUser();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          patchMe(token, {
            email: newEmail('burst'),
            currentPassword: `burst guess ${i}`,
          }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([400, 400, 400, 400, 400, 429, 429, 429]);
      expect(await failuresOf(signUp.user.id)).toBeGreaterThanOrEqual(5);
    });

    it('the right password changes the email and clears earlier failures', async () => {
      const { auth: signUp, token } = await newUser();
      await patchMe(token, {
        email: newEmail('first-try'),
        currentPassword: 'typo',
      }).expect(400);
      const newAddress = newEmail('confirmed');
      const res = await patchMe(token, {
        email: newAddress,
        currentPassword: PASSWORD,
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toEqual({
        ...signUp.user,
        email: newAddress,
        emailVerified: false,
      });
      expect(await failuresOf(signUp.user.id)).toBe(0);
      await waitForEmail(newAddress, SUBJECT.verify);
    });

    it('a Google-only account confirms with a fresh Google sign-in for its own identity', async () => {
      const social = await socialOnlyUser();

      const missing = await patchMe(social.accessToken, {
        email: newEmail('social-missing'),
      }).expect(400);
      expect(errorOf(missing).code).toBe('CONFIRM_WITH_PROVIDER');
      const withPassword = await patchMe(social.accessToken, {
        email: newEmail('social-pw'),
        currentPassword: 'anything',
      }).expect(400);
      expect(errorOf(withPassword).code).toBe('CONFIRM_WITH_PROVIDER');
      const bad = await patchMe(social.accessToken, {
        email: newEmail('social-bad'),
        provider: 'google',
        idToken: 'not a token',
      }).expect(400);
      expect(errorOf(bad).code).toBe('REAUTH_FAILED');

      // A valid Google sign-in, but for someone else's Google account.
      const other = await patchMe(social.accessToken, {
        email: newEmail('social-other'),
        provider: 'google',
        idToken: googleToken(`${social.googleSub}-someone-else`),
      }).expect(400);
      expect(errorOf(other)).toEqual({
        code: 'REAUTH_FAILED',
        message:
          'We couldn’t confirm it’s you. Please sign in with the Google account you use for Lamba.',
      });
      let me = dataOf<MeResult>(await getMe(social.accessToken).expect(200));
      expect(me.user.email).toBe(social.user.email);

      const newAddress = newEmail('social-ok');
      const res = await patchMe(social.accessToken, {
        email: newAddress,
        provider: 'google',
        idToken: googleToken(social.googleSub),
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toMatchObject({
        email: newAddress,
        emailVerified: false,
      });
      me = dataOf<MeResult>(await getMe(social.accessToken).expect(200));
      expect(me.user.email).toBe(newAddress);
    });

    it('a Google sign-in older than 5 minutes is REAUTH_FAILED; a fresh one works', async () => {
      const social = await socialOnlyUser();
      const issuedAgo = (sec: number) =>
        JSON.stringify({
          sub: social.googleSub,
          emailVerified: true,
          issuedAt: Math.floor(Date.now() / 1000) - sec,
        });
      const stale = await patchMe(social.accessToken, {
        email: newEmail('social-stale'),
        provider: 'google',
        idToken: issuedAgo(6 * 60),
      }).expect(400);
      expect(errorOf(stale).code).toBe('REAUTH_FAILED');
      const me = dataOf<MeResult>(await getMe(social.accessToken).expect(200));
      expect(me.user.email).toBe(social.user.email);

      await patchMe(social.accessToken, {
        email: newEmail('social-fresh'),
        provider: 'google',
        idToken: issuedAgo(4 * 60),
      }).expect(200);
    });

    it('a provider without its token is a friendly 400', async () => {
      const social = await socialOnlyUser();
      const res = await patchMe(social.accessToken, {
        email: newEmail('no-token'),
        provider: 'google',
      }).expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Please sign in with Google again.',
        },
      });
    });

    it('name, campus and time zone need no password', async () => {
      const { auth: signUp, token } = await newUser();
      const res = await patchMe(token, {
        name: 'Just A Name',
        campus: 'CCI Ikeja',
        timezone: 'Europe/London',
      }).expect(200);
      expect(dataOf<{ user: AppUser }>(res).user).toEqual({
        ...signUp.user,
        name: 'Just A Name',
        campus: 'CCI Ikeja',
      });
      expect(await failuresOf(signUp.user.id)).toBe(0);
    });
  });

  describe('POST /me/password', () => {
    it('wrong current password: the app’s message, still signed in', async () => {
      const { email, token } = await newUser();
      const res = await changePassword(token, 'not my password', NEW_PASSWORD);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: {
          code: 'WRONG_PASSWORD',
          message: "That isn't your current password",
        },
      });
      await getMe(token).expect(200);
      await signIn(email, PASSWORD).expect(200);
    });

    it('success keeps this session, ends the others, and emails', async () => {
      const { email, auth: current, token } = await newUser();
      const other = dataOf<AuthResult>(
        await signIn(email, PASSWORD).expect(200),
      );
      const third = dataOf<AuthResult>(
        await signIn(email, PASSWORD).expect(200),
      );
      transport.clear();

      await changePassword(token, PASSWORD, NEW_PASSWORD)
        .expect(200)
        .expect({ data: { ok: true } });

      // This phone stays signed in, refresh included.
      await getMe(token).expect(200);
      await authPost('refresh', {
        refreshToken: current.refreshToken,
      }).expect(200);
      // The others are signed out: access and refresh tokens both fail.
      for (const s of [other, third]) {
        await getMe(s.accessToken).expect(401);
        await authPost('refresh', { refreshToken: s.refreshToken }).expect(401);
      }

      await waitForEmail(email, SUBJECT.passwordChanged);
      const old = await signIn(email, PASSWORD).expect(401);
      expect(errorOf(old).message).toBe('Wrong email or password');
      await signIn(email, NEW_PASSWORD).expect(200);
    });

    it('refuses a weak password or the current one', async () => {
      const { email, token } = await newUser('Grace Hopper');
      const cases: [string, string, string][] = [
        [
          'short',
          'WEAK_PASSWORD',
          'Your password needs at least 8 characters.',
        ],
        [
          'password123',
          'WEAK_PASSWORD',
          'That password is too common and easy to guess. Please choose another.',
        ],
        [
          email,
          'WEAK_PASSWORD',
          'Your password can’t be your email or name. Please choose another.',
        ],
        [
          'Grace Hopper',
          'WEAK_PASSWORD',
          'Your password can’t be your email or name. Please choose another.',
        ],
        [PASSWORD, 'SAME_PASSWORD', 'Pick a password you haven’t used here'],
      ];
      for (const [newPassword, code, message] of cases) {
        const res = await changePassword(token, PASSWORD, newPassword).expect(
          400,
        );
        expect(res.body).toEqual({ error: { code, message } });
      }
      await signIn(email, PASSWORD).expect(200);
    });

    it('refuses an account without a password', async () => {
      const social = await socialOnlyUser();
      const res = await changePassword(
        social.accessToken,
        'anything at all',
        NEW_PASSWORD,
      ).expect(400);
      expect(errorOf(res).code).toBe('NO_PASSWORD');
      await getMe(social.accessToken).expect(200);
    });

    it('pauses after 5 wrong current passwords, without signing out', async () => {
      const { email, token } = await newUser();
      for (let i = 0; i < 5; i++) {
        const res = await changePassword(token, `guess ${i}`, NEW_PASSWORD);
        expect(res.status).toBe(400);
        expect(errorOf(res).code).toBe('WRONG_PASSWORD');
      }
      // Now even the right password waits.
      const res = await changePassword(token, PASSWORD, NEW_PASSWORD).expect(
        429,
      );
      expect(errorOf(res).code).toBe('TOO_MANY_ATTEMPTS');
      expect(errorOf(res).message).toMatch(/wait 15 minutes/);
      // Still signed in, password unchanged, and sign-in isn't affected.
      await getMe(token).expect(200);
      await signIn(email, PASSWORD).expect(200);
    });

    it('refuses bad bodies with a friendly 400', async () => {
      const { token } = await newUser();
      const res = await changePassword(token, '', NEW_PASSWORD).expect(400);
      expect(res.body).toEqual({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Please enter your current password.',
        },
      });
    });
  });
});

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

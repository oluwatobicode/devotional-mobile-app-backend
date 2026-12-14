import { getQueueToken } from '@nestjs/bullmq';
import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CurrentUser } from '../src/common/decorators/current-user.decorator';
import type { AuthContext } from '../src/common/types/request.types';
import { sha256 } from '../src/common/utils/token';
import { EmailTokenType } from '../src/generated/prisma/client';
import { MailWorkerModule } from '../src/mail/mail.processor';
import { MAIL_QUEUE } from '../src/mail/mail.queue';
import { MailService } from '../src/mail/mail.service';
import {
  findLink,
  LogTransport,
  MAIL_TRANSPORT,
  type SentEmail,
} from '../src/mail/mail.transport';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AppUser, AuthResult } from '../src/types/auth.types';

/**
 * Block 2.4: email verification and password reset. The real `mail` queue
 * on the test Redis with the worker's processor in this process
 * (MailWorkerModule) and the log transport standing in for Resend, so the
 * tests read the links out of the emails the way a user would.
 */

@Controller('test-email-auth')
class EmailAuthTestController {
  /** A protected route (no @Public()). */
  @Get('me')
  me(@CurrentUser() auth: AuthContext): { userId: string } {
    return { userId: auth.userId };
  }
}

// bcrypt (cost 12) on every sign-up / sign-in / reset.
jest.setTimeout(60_000);

const DOMAIN = '@email-auth-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const NEW_PASSWORD = 'evening psalms by lamplight 3';
const LINK_INVALID = {
  code: 'LINK_INVALID',
  message: 'This link has expired or was already used. Ask for a new one.',
};
const SUBJECT = {
  welcome: 'Welcome to Lamba',
  verify: 'Confirm your email for Lamba',
  reset: 'Reset your Lamba password',
  changed: 'Your Lamba password was changed',
};

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let ipCounter = 0;
/** A fresh client IP per call, so per-IP limits never get in the way. */
const nextIp = () =>
  `10.24.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

/** The token in an email's `lambapp://` link. */
function tokenIn(email: SentEmail): string {
  const link = findLink(email, 'lambapp://');
  expect(link).toBeDefined();
  const token = new URL(link!).searchParams.get('token');
  expect(token).toBeTruthy();
  return token!;
}

describe('Auth: email verification and password reset (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let transport: LogTransport;
  let queue: Queue;
  let emailCounter = 0;

  const http = () => request(app.getHttpServer());
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++emailCounter}${DOMAIN}`;
  const post = (path: string, body: object = {}, accessToken?: string) => {
    const req = http()
      .post(`/v1/auth/${path}`)
      .set('X-Forwarded-For', nextIp());
    if (accessToken) req.set('Authorization', `Bearer ${accessToken}`);
    return req.send(body);
  };
  const me = (accessToken: string) =>
    http()
      .get('/v1/test-email-auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
  const signIn = (email: string, password: string) =>
    post('sign-in', { email, password });

  /** Every queued email has been processed. */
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

  const sentTo = (to: string, subject?: string) =>
    transport.sent.filter(
      (e) => e.to === to && (!subject || e.subject === subject),
    );

  const waitForEmail = (to: string, subject: string, notToken?: string) =>
    transport.waitFor(
      (e) =>
        e.to === to &&
        e.subject === subject &&
        (!notToken || !e.text.includes(notToken)),
    );

  /** Signs up a new user; returns the auth result and the verify token. */
  async function newUser(): Promise<{
    email: string;
    auth: AuthResult;
    verifyToken: string;
  }> {
    const email = newEmail();
    const res = await post('sign-up', {
      name: 'Treasure Odetokun',
      email,
      password: PASSWORD,
    }).expect(201);
    const verifyToken = tokenIn(await waitForEmail(email, SUBJECT.verify));
    return { email, auth: dataOf<AuthResult>(res), verifyToken };
  }

  /** Asks for a reset link and returns its token. */
  async function resetTokenFor(email: string, notToken?: string) {
    await post('forgot-password', { email }).expect(200);
    return tokenIn(await waitForEmail(email, SUBJECT.reset, notToken));
  }

  const expectLinkInvalid = (res: request.Response) => {
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: LINK_INVALID });
  };

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, MailWorkerModule],
      controllers: [EmailAuthTestController],
    }).compile();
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

  beforeEach(() => transport.clear());
  afterEach(() => jest.restoreAllMocks());

  describe('verify email', () => {
    it('sign-up sends welcome and a verify link; the link verifies once, signed out', async () => {
      const { email, auth, verifyToken } = await newUser();
      expect(auth.user.emailVerified).toBe(false);
      await waitForEmail(email, SUBJECT.welcome);

      const verifyEmail = sentTo(email, SUBJECT.verify)[0];
      expect(findLink(verifyEmail, 'lambapp://')).toBe(
        `lambapp://verify-email?token=${verifyToken}`,
      );

      // Only the hash is stored, 24 hours ahead.
      const row = await prisma.emailToken.findFirstOrThrow({
        where: { userId: auth.user.id, type: EmailTokenType.VERIFY_EMAIL },
      });
      expect(row.tokenHash).toBe(sha256(verifyToken));
      const hours = (row.expiresAt.getTime() - row.createdAt.getTime()) / 3.6e6;
      expect(hours).toBeCloseTo(24, 1);

      const res = await post('verify-email', { token: verifyToken }).expect(
        200,
      );
      const { user } = dataOf<{ user: AppUser }>(res);
      expect(user).toEqual({ ...auth.user, emailVerified: true });
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: auth.user.id },
      });
      expect(stored.emailVerifiedAt).toBeInstanceOf(Date);

      // A second use fails.
      expectLinkInvalid(await post('verify-email', { token: verifyToken }));
    });

    it('expired, unknown and reset tokens all fail with the same message', async () => {
      const { email, auth, verifyToken } = await newUser();

      await prisma.emailToken.updateMany({
        where: { tokenHash: sha256(verifyToken) },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expectLinkInvalid(await post('verify-email', { token: verifyToken }));

      expectLinkInvalid(
        await post('verify-email', { token: 'not-a-real-token' }),
      );

      const resetToken = await resetTokenFor(email);
      expectLinkInvalid(await post('verify-email', { token: resetToken }));
      // …and the reset link wasn't spent by that.
      await post('reset-password', {
        token: resetToken,
        password: NEW_PASSWORD,
      }).expect(200);

      // A verify token doesn't reset a password either.
      await prisma.emailToken.updateMany({
        where: { tokenHash: sha256(verifyToken) },
        data: { expiresAt: new Date(Date.now() + 60_000) },
      });
      expectLinkInvalid(
        await post('reset-password', {
          token: verifyToken,
          password: 'yet another good password 9',
        }),
      );

      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: auth.user.id },
      });
      expect(stored.emailVerifiedAt).toBeNull();
    });

    it('a missing token is a validation error', async () => {
      const res = await post('verify-email', {}).expect(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    });

    it('resend issues a new link and the old one stops working', async () => {
      const { email, auth, verifyToken } = await newUser();
      transport.clear();

      await post('verify-email/resend', {}, auth.accessToken)
        .expect(200)
        .expect({ data: { ok: true } });
      const newToken = tokenIn(
        await waitForEmail(email, SUBJECT.verify, verifyToken),
      );
      expect(newToken).not.toBe(verifyToken);

      expectLinkInvalid(await post('verify-email', { token: verifyToken }));
      await post('verify-email', { token: newToken }).expect(200);
    });

    it('resend when already verified succeeds and sends nothing', async () => {
      const { email, auth, verifyToken } = await newUser();
      await post('verify-email', { token: verifyToken }).expect(200);
      await drainQueue();
      transport.clear();

      await post('verify-email/resend', {}, auth.accessToken)
        .expect(200)
        .expect({ data: { ok: true } });
      await drainQueue();
      expect(sentTo(email)).toHaveLength(0);
    });

    it('resend needs a session and is limited to 3 an hour per user', async () => {
      await post('verify-email/resend').expect(401);

      const { auth } = await newUser();
      for (let i = 0; i < 3; i++) {
        await post('verify-email/resend', {}, auth.accessToken).expect(200);
      }
      const res = await post('verify-email/resend', {}, auth.accessToken);
      expect(res.status).toBe(429);
    });

    it('two verifies with the same token at once: exactly one wins', async () => {
      const { verifyToken } = await newUser();
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          post('verify-email', { token: verifyToken }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 400, 400, 400]);
      for (const r of results.filter((r) => r.status === 400)) {
        expectLinkInvalid(r);
      }
    });
  });

  describe('forgot and reset password', () => {
    it('an unknown email still gets 200 and nothing is sent', async () => {
      const email = newEmail('nobody');
      await post('forgot-password', { email })
        .expect(200)
        .expect({ data: { ok: true } });
      await drainQueue();
      expect(sentTo(email)).toHaveLength(0);
    });

    it('a Google-only account gets a "how you sign in" email, never a reset link', async () => {
      const email = newEmail('googleonly');
      await prisma.user.create({
        data: {
          email,
          name: 'Ada',
          dekWrapped: new Uint8Array(61),
          identities: {
            create: { provider: 'GOOGLE', providerUserId: `g-${email}` },
          },
        },
      });

      await post('forgot-password', { email })
        .expect(200)
        .expect({ data: { ok: true } });
      const sent = await waitForEmail(email, 'How you sign in to Lamba');
      expect(sent.text).toContain('you sign in with Google');
      expect(sent.text).toContain('Continue with Google');
      expect(findLink(sent, 'lambapp://')).toBeUndefined();
      await drainQueue();
      expect(sentTo(email, SUBJECT.reset)).toHaveLength(0);
      expect(
        await prisma.emailToken.count({ where: { user: { email } } }),
      ).toBe(0);
    });

    it('a real account gets a 1-hour link; the reset works once, signs out every session and sends password-changed', async () => {
      const { email, auth } = await newUser();
      const second = dataOf<AuthResult>(
        await signIn(email, PASSWORD).expect(200),
      );
      await me(auth.accessToken).expect(200);
      await me(second.accessToken).expect(200);

      const token = await resetTokenFor(email);
      const resetEmail = sentTo(email, SUBJECT.reset)[0];
      expect(findLink(resetEmail, 'lambapp://')).toBe(
        `lambapp://reset-password?token=${token}`,
      );
      const row = await prisma.emailToken.findUniqueOrThrow({
        where: { tokenHash: sha256(token) },
      });
      expect(row.type).toBe(EmailTokenType.RESET_PASSWORD);
      const minutes = (row.expiresAt.getTime() - row.createdAt.getTime()) / 6e4;
      expect(minutes).toBeCloseTo(60, 0);

      await post('reset-password', { token, password: NEW_PASSWORD })
        .expect(200)
        .expect({ data: { ok: true } });

      // Every session is gone: access and refresh tokens fail.
      for (const session of [auth, second]) {
        await me(session.accessToken).expect(401);
        await post('refresh', { refreshToken: session.refreshToken }).expect(
          401,
        );
      }

      await waitForEmail(email, SUBJECT.changed);

      // Old password out, new one in.
      await signIn(email, PASSWORD).expect(401);
      await signIn(email, NEW_PASSWORD).expect(200);

      // The link worked once.
      expectLinkInvalid(
        await post('reset-password', {
          token,
          password: 'a third strong password 5',
        }),
      );
    });

    it('a reset retires the user’s other reset links', async () => {
      const { email } = await newUser();
      const first = await resetTokenFor(email);
      const second = await resetTokenFor(email, first);
      await post('reset-password', {
        token: second,
        password: NEW_PASSWORD,
      }).expect(200);
      expectLinkInvalid(
        await post('reset-password', {
          token: first,
          password: 'a third strong password 5',
        }),
      );
    });

    it('an expired reset link fails with the same message', async () => {
      const { email } = await newUser();
      const token = await resetTokenFor(email);
      await prisma.emailToken.update({
        where: { tokenHash: sha256(token) },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expectLinkInvalid(
        await post('reset-password', { token, password: NEW_PASSWORD }),
      );
    });

    it('a weak password is refused and the link still works', async () => {
      const { email } = await newUser();
      const token = await resetTokenFor(email);

      const weak = await post('reset-password', {
        token,
        password: 'password',
      }).expect(400);
      expect(errorOf(weak).code).toBe('WEAK_PASSWORD');
      const sameAsEmail = await post('reset-password', {
        token,
        password: email,
      }).expect(400);
      expect(errorOf(sameAsEmail).code).toBe('WEAK_PASSWORD');

      await post('reset-password', { token, password: NEW_PASSWORD }).expect(
        200,
      );
      await signIn(email, NEW_PASSWORD).expect(200);
    });

    it('a reset clears the sign-in lockout for that email', async () => {
      const { email } = await newUser();
      const ip = nextIp();
      const tryWrong = () =>
        http()
          .post('/v1/auth/sign-in')
          .set('X-Forwarded-For', ip)
          .send({ email, password: 'not my password at all' });
      for (let i = 0; i < 5; i++) await tryWrong().expect(401);
      await tryWrong().expect(429);

      const token = await resetTokenFor(email);
      await post('reset-password', { token, password: NEW_PASSWORD }).expect(
        200,
      );
      await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', ip)
        .send({ email, password: NEW_PASSWORD })
        .expect(200);
    });

    it('at most 3 reset emails an hour per address; the 4th still says ok', async () => {
      const { email } = await newUser();
      await drainQueue();
      for (let i = 0; i < 4; i++) {
        await post('forgot-password', { email: ` ${email.toUpperCase()} ` })
          .expect(200)
          .expect({ data: { ok: true } });
      }
      await drainQueue();
      expect(sentTo(email, SUBJECT.reset)).toHaveLength(3);
      expect(
        await prisma.emailToken.count({
          where: {
            user: { email },
            type: EmailTokenType.RESET_PASSWORD,
          },
        }),
      ).toBe(3);
    });

    it('two resets with the same token at once: exactly one wins', async () => {
      const { email, auth } = await newUser();
      const token = await resetTokenFor(email);
      const passwords = [
        'first racing password 1',
        'second racing password 2',
        'third racing password 3',
      ];
      const results = await Promise.all(
        passwords.map((password) =>
          post('reset-password', { token, password }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
      for (const r of results.filter((r) => r.status === 400)) {
        expectLinkInvalid(r);
      }

      const winner = passwords[results.findIndex((r) => r.status === 200)];
      await signIn(email, winner).expect(200);
      for (const loser of passwords.filter((p) => p !== winner)) {
        await signIn(email, loser).expect(401);
      }
      await me(auth.accessToken).expect(401);
      await drainQueue();
      expect(sentTo(email, SUBJECT.changed)).toHaveLength(1);
    });
  });

  describe('mail queue down', () => {
    it('sign-up still succeeds (and logs) when the email can’t be queued', async () => {
      const mail = app.get(MailService);
      const send = jest
        .spyOn(mail, 'send')
        .mockRejectedValue(new Error('queue is down'));
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const email = newEmail('offline');
      const res = await post('sign-up', {
        name: 'Ada Offline',
        email,
        password: PASSWORD,
      }).expect(201);
      const { user, accessToken } = dataOf<AuthResult>(res);
      expect(user.email).toBe(email);
      await me(accessToken).expect(200);

      expect(send.mock.calls.map((c) => c[0])).toEqual([
        'welcome',
        'verify-email',
      ]);
      expect(logged).toHaveBeenCalledTimes(2);
      expect(sentTo(email)).toHaveLength(0);

      // Once mail is back, the user can ask for a new link.
      send.mockRestore();
      await post('verify-email/resend', {}, accessToken).expect(200);
      const token = tokenIn(await waitForEmail(email, SUBJECT.verify));
      await post('verify-email', { token }).expect(200);
    });

    it('forgot-password still says ok when the email can’t be queued', async () => {
      const { email } = await newUser();
      jest
        .spyOn(app.get(MailService), 'send')
        .mockRejectedValue(new Error('queue is down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await post('forgot-password', { email })
        .expect(200)
        .expect({ data: { ok: true } });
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

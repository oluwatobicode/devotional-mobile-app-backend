import { Controller, Get, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { CurrentUser } from '../src/common/decorators/current-user.decorator';
import type { AuthContext } from '../src/common/types/request.types';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  AppleApiError,
  AppleAuthService,
  AppleTokenError,
  type AppleProfile,
} from '../src/modules/auth/apple-auth.service';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from '../src/modules/auth/google-auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { FALLBACK_NAME } from '../src/modules/auth/social-auth.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AuthResult } from '../src/types/auth.types';

/**
 * Block 2.5: Google and Apple sign-in, with both providers replaced by fakes
 * (no network). A fake token is the JSON of the profile the provider would
 * vouch for; anything else is refused like a bad signature.
 */

@Controller('test-social')
class SocialTestController {
  /** A protected route (no @Public()). */
  @Get('me')
  me(@CurrentUser() auth: AuthContext): AuthContext {
    return auth;
  }
}

class FakeGoogle {
  configured = true;
  isConfigured(): boolean {
    return this.configured;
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

class FakeApple {
  exchangeCode = jest.fn<Promise<string>, [string]>();
  isConfigured(): boolean {
    return true;
  }
  canExchangeCodes(): boolean {
    return true;
  }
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

jest.setTimeout(60_000);

const DOMAIN = '@social-e2e.test';
const RUN = `e2e-social-${Date.now()}`;
type ErrorBody = { error: { code: string; message: string } };
const resultOf = (res: request.Response) =>
  (res.body as { data: AuthResult }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

async function createApp(
  build: (b: ReturnType<typeof Test.createTestingModule>) => void,
): Promise<INestApplication<App>> {
  const builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: [SocialTestController],
  });
  build(builder);
  const app = (
    await builder.compile()
  ).createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  return app;
}

describe('Auth: Google and Apple sign-in (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  const google = new FakeGoogle();
  const apple = new FakeApple();
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const nextSub = (tag: string) => `${RUN}-${tag}-${++counter}`;
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++counter}${DOMAIN}`;

  const googleSignIn = (profile: Partial<GoogleProfile>, extra = {}) =>
    http()
      .post('/v1/auth/google')
      .set('X-App-Platform', 'android')
      .send({ idToken: JSON.stringify(profile), ...extra });
  const appleSignIn = (profile: Partial<AppleProfile>, extra = {}) =>
    http()
      .post('/v1/auth/apple')
      .set('X-App-Platform', 'ios')
      .send({ identityToken: JSON.stringify(profile), ...extra });

  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  /** A password account made the way sign-up makes one. */
  const passwordUser = (email: string, verified: boolean) =>
    prisma.user.create({
      data: newUserData(crypto, {
        email,
        name: 'Password Person',
        passwordHash:
          '$2b$12$notarealhashnotarealhashnotarealhashnotarealhash1',
        emailVerifiedAt: verified ? new Date() : null,
      }),
      select: { id: true },
    });

  const cleanUsers = () =>
    prisma.user.deleteMany({
      where: {
        OR: [
          { email: { endsWith: DOMAIN } },
          { identities: { some: { providerUserId: { startsWith: RUN } } } },
        ],
      },
    });

  beforeAll(async () => {
    app = await createApp((b) =>
      b
        .overrideProvider(GoogleAuthService)
        .useValue(google)
        .overrideProvider(AppleAuthService)
        .useValue(apple),
    );
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    crypto = app.get(CryptoService);
    await cleanUsers();
  });

  afterAll(async () => {
    await cleanUsers();
    await redis.client.flushdb();
    await app.close();
  });

  beforeEach(async () => {
    await redis.client.flushdb();
    apple.exchangeCode.mockReset();
    apple.exchangeCode.mockResolvedValue('apple-refresh-token');
  });

  describe('Google', () => {
    it('creates a new user without a password, verified, with Preferences and a data key, and returns the sign-in shape', async () => {
      const email = newEmail('g-new');
      const sub = nextSub('g');
      const res = await googleSignIn(
        { sub, email, emailVerified: true, name: 'Ada Lovelace' },
        { timezone: 'europe/london' },
      ).expect(200);

      const body = resultOf(res);
      expect(Object.keys(body).sort()).toEqual(
        ['accessToken', 'expiresIn', 'refreshToken', 'user'].sort(),
      );
      expect(body.user).toEqual({
        id: expect.any(String) as string,
        name: 'Ada Lovelace',
        email,
        emailVerified: true,
        joinedAt: expect.stringMatching(/Z$/) as string,
      });
      expect(body.expiresIn).toBe(900);

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: body.user.id },
        include: { preferences: true, identities: true },
      });
      expect(row.passwordHash).toBeNull();
      expect(row.emailVerifiedAt).toBeInstanceOf(Date);
      expect(row.timezone).toBe('Europe/London');
      expect(row.dekWrapped.length).toBeGreaterThan(32);
      expect(row.preferences).toMatchObject({
        theme: 'system',
        avatar: 'lamb',
      });
      expect(row.identities).toEqual([
        expect.objectContaining({
          provider: 'GOOGLE',
          providerUserId: sub,
          email,
          appleRefreshTokenEnc: null,
        }),
      ]);
    });

    it('signs a returning Google user into the same account', async () => {
      const email = newEmail('g-return');
      const sub = nextSub('g');
      const first = resultOf(
        await googleSignIn({
          sub,
          email,
          emailVerified: true,
          name: 'Ada',
        }).expect(200),
      );
      // Google now reports a new address and name: the account keeps its own.
      const second = resultOf(
        await googleSignIn({
          sub,
          email: newEmail('g-changed'),
          emailVerified: true,
          name: 'Someone Else',
        }).expect(200),
      );

      expect(second.user).toEqual(first.user);
      expect(second.refreshToken).not.toBe(first.refreshToken);
      const identities = await prisma.authIdentity.findMany({
        where: { providerUserId: sub },
      });
      expect(identities).toHaveLength(1);
    });

    it('links to a verified password account when Google verified the email too', async () => {
      const email = newEmail('g-link');
      const existing = await passwordUser(email, true);
      const sub = nextSub('g');

      const res = await googleSignIn({
        sub,
        email,
        emailVerified: true,
        name: 'X',
      }).expect(200);
      expect(resultOf(res).user).toMatchObject({
        id: existing.id,
        name: 'Password Person',
        emailVerified: true,
      });
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: existing.id },
        include: { identities: true },
      });
      expect(row.passwordHash).not.toBeNull();
      expect(row.identities).toEqual([
        expect.objectContaining({ provider: 'GOOGLE', providerUserId: sub }),
      ]);

      // Next time it's a returning sign-in.
      const again = await googleSignIn({ sub, emailVerified: true }).expect(
        200,
      );
      expect(resultOf(again).user.id).toBe(existing.id);
    });

    it('refuses to link to an account whose email we have not verified (409 ACCOUNT_EXISTS)', async () => {
      const email = newEmail('g-unverified');
      const existing = await passwordUser(email, false);

      const res = await googleSignIn({
        sub: nextSub('g'),
        email,
        emailVerified: true,
      }).expect(409);
      expect(errorOf(res)).toEqual({
        code: 'ACCOUNT_EXISTS',
        message:
          'This email already has a Lamba account. Please sign in with your email and password, or reset your password if you’ve forgotten it.',
      });
      expect(
        await prisma.authIdentity.count({ where: { userId: existing.id } }),
      ).toBe(0);
    });

    it('refuses to link when Google has not verified the email (email_verified: false)', async () => {
      const email = newEmail('g-google-unverified');
      const existing = await passwordUser(email, true);

      const res = await googleSignIn({
        sub: nextSub('g'),
        email,
        emailVerified: false,
      });
      expectError(res, 409, 'ACCOUNT_EXISTS');
      expect(
        await prisma.authIdentity.count({ where: { userId: existing.id } }),
      ).toBe(0);
    });

    it('refuses to create an account when Google has not verified a new email', async () => {
      const email = newEmail('g-new-unverified');
      const res = await googleSignIn({
        sub: nextSub('g'),
        email,
        emailVerified: false,
      });
      expectError(res, 400, 'SOCIAL_EMAIL_UNVERIFIED');
      expect(errorOf(res).message).toBe(
        'Google hasn’t confirmed your email address yet. Please confirm it with Google and try again, or sign up with your email.',
      );
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it('two first sign-ins at once end in one account', async () => {
      const sub = nextSub('g');
      const profile = { sub, email: newEmail('g-race'), emailVerified: true };
      const results = await Promise.all(
        [0, 1, 2].map(() => googleSignIn(profile)),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(new Set(results.map((r) => resultOf(r).user.id)).size).toBe(1);
      expect(
        await prisma.authIdentity.count({ where: { providerUserId: sub } }),
      ).toBe(1);
    });

    it('refuses a token the provider does not accept (401 SOCIAL_SIGN_IN_FAILED)', async () => {
      const res = await http()
        .post('/v1/auth/google')
        .send({ idToken: 'forged.token.here' });
      expectError(res, 401, 'SOCIAL_SIGN_IN_FAILED');
      expect(errorOf(res).message).toBe(
        'We couldn’t confirm your Google sign-in. Please try again.',
      );
    });

    it('validates the body', async () => {
      const res = await http().post('/v1/auth/google').send({});
      expectError(res, 400, 'VALIDATION_FAILED');
    });

    it('returns a session that works on a protected route', async () => {
      const auth = resultOf(
        await googleSignIn({
          sub: nextSub('g'),
          email: newEmail('g-session'),
          emailVerified: true,
        }).expect(200),
      );
      const me = await http()
        .get('/v1/test-social/me')
        .set('Authorization', `Bearer ${auth.accessToken}`)
        .expect(200);
      expect((me.body as { data: AuthContext }).data.userId).toBe(auth.user.id);

      const refreshed = await http()
        .post('/v1/auth/refresh')
        .send({ refreshToken: auth.refreshToken })
        .expect(200);
      expect(resultOf(refreshed).user.id).toBe(auth.user.id);
    });
  });

  describe('Apple', () => {
    const verified = (email: string) => ({
      email,
      emailVerified: true,
      isPrivateEmail: false,
    });

    it('creates a new user with the first-time name and never changes it on later sign-ins', async () => {
      const sub = nextSub('a');
      const email = newEmail('a-new');
      const first = resultOf(
        await appleSignIn(
          { sub, ...verified(email) },
          {
            name: { givenName: 'Grace', familyName: 'Hopper' },
            timezone: 'Africa/Accra',
          },
        ).expect(200),
      );
      expect(first.user).toMatchObject({
        name: 'Grace Hopper',
        email,
        emailVerified: true,
      });

      const again = resultOf(
        await appleSignIn(
          { sub, ...verified(email) },
          { name: 'Different Name' },
        ).expect(200),
      );
      expect(again.user.id).toBe(first.user.id);
      expect(again.user.name).toBe('Grace Hopper');
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: first.user.id },
      });
      expect(row.name).toBe('Grace Hopper');
      expect(row.passwordHash).toBeNull();
      expect(row.timezone).toBe('Africa/Accra');
    });

    it('signs in a returning Apple user whose token has no email (only sub)', async () => {
      const sub = nextSub('a');
      const email = newEmail('a-return');
      const first = resultOf(
        await appleSignIn(
          { sub, ...verified(email) },
          { name: 'Grace' },
        ).expect(200),
      );

      const res = await appleSignIn({
        sub,
        emailVerified: false,
        isPrivateEmail: false,
      }).expect(200);
      expect(resultOf(res).user).toEqual(first.user);
      // The identity keeps the address it had.
      const identity = await prisma.authIdentity.findFirstOrThrow({
        where: { providerUserId: sub },
      });
      expect(identity.email).toBe(email);
    });

    it('accepts a private relay email as a normal, verified email', async () => {
      const sub = nextSub('a');
      const relay = `${sub}@privaterelay.appleid.com`;
      const res = await appleSignIn(
        { sub, email: relay, emailVerified: true, isPrivateEmail: true },
        { name: 'Relay Person' },
      ).expect(200);
      expect(resultOf(res).user).toMatchObject({
        email: relay,
        emailVerified: true,
        name: 'Relay Person',
      });
    });

    it('uses the fallback name when Apple sends none', async () => {
      const res = await appleSignIn({
        sub: nextSub('a'),
        ...verified(newEmail('a-noname')),
      }).expect(200);
      expect(resultOf(res).user.name).toBe(FALLBACK_NAME);
    });

    it('asks for the email when a first sign-in has none (400 SOCIAL_EMAIL_MISSING)', async () => {
      const res = await appleSignIn({
        sub: nextSub('a'),
        emailVerified: false,
        isPrivateEmail: false,
      });
      expectError(res, 400, 'SOCIAL_EMAIL_MISSING');
    });

    it('links to a verified account and refuses an unverified one with Apple wording', async () => {
      const linkEmail = newEmail('a-link');
      const existing = await passwordUser(linkEmail, true);
      const linked = await appleSignIn(
        { sub: nextSub('a'), ...verified(linkEmail) },
        { name: 'Ignored Name' },
      ).expect(200);
      expect(resultOf(linked).user).toMatchObject({
        id: existing.id,
        name: 'Password Person',
      });

      const otherEmail = newEmail('a-unverified');
      await passwordUser(otherEmail, false);
      const refused = await appleSignIn({
        sub: nextSub('a'),
        ...verified(otherEmail),
      });
      expectError(refused, 409, 'ACCOUNT_EXISTS');
      expect(errorOf(refused).message).toBe(
        'This email already has a Lamba account. Please sign in with your email and password, or reset your password if you’ve forgotten it.',
      );
    });

    it('exchanges the authorization code and stores the refresh token encrypted with the user’s key', async () => {
      const sub = nextSub('a');
      apple.exchangeCode.mockResolvedValueOnce('r.first-apple-refresh-token');
      const auth = resultOf(
        await appleSignIn(
          { sub, ...verified(newEmail('a-code')) },
          { authorizationCode: 'c.first-code', name: 'Coded' },
        ).expect(200),
      );
      expect(apple.exchangeCode).toHaveBeenCalledWith('c.first-code');

      const identity = await prisma.authIdentity.findFirstOrThrow({
        where: { providerUserId: sub },
      });
      const stored = identity.appleRefreshTokenEnc;
      expect(stored).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(stored!).toString('latin1')).not.toContain(
        'first-apple-refresh-token',
      );
      await expect(
        crypto.decryptFor(auth.user.id, stored!, APPLE_REFRESH_TOKEN_CONTEXT),
      ).resolves.toBe('r.first-apple-refresh-token');
      // Bound to its context: it can't be passed off as another field.
      await expect(
        crypto.decryptFor(auth.user.id, stored!, 'someOther.field'),
      ).rejects.toThrow();

      // A later code replaces it.
      apple.exchangeCode.mockResolvedValueOnce('r.second-apple-refresh-token');
      await appleSignIn(
        { sub, emailVerified: false, isPrivateEmail: false },
        { authorizationCode: 'c.second-code' },
      ).expect(200);
      const updated = await prisma.authIdentity.findFirstOrThrow({
        where: { providerUserId: sub },
      });
      await expect(
        crypto.decryptFor(
          auth.user.id,
          updated.appleRefreshTokenEnc!,
          APPLE_REFRESH_TOKEN_CONTEXT,
        ),
      ).resolves.toBe('r.second-apple-refresh-token');
    });

    it('still signs in when the code exchange fails, and keeps any token already stored', async () => {
      const sub = nextSub('a');
      apple.exchangeCode.mockRejectedValueOnce(
        new AppleApiError('Apple /auth/token failed (400 invalid_grant)', 400),
      );
      const auth = resultOf(
        await appleSignIn(
          { sub, ...verified(newEmail('a-code-fail')) },
          { authorizationCode: 'c.expired' },
        ).expect(200),
      );
      const identity = await prisma.authIdentity.findFirstOrThrow({
        where: { providerUserId: sub },
      });
      expect(identity.appleRefreshTokenEnc).toBeNull();

      await http()
        .get('/v1/test-social/me')
        .set('Authorization', `Bearer ${auth.accessToken}`)
        .expect(200);
    });

    it('refuses a token the provider does not accept (401 SOCIAL_SIGN_IN_FAILED)', async () => {
      const res = await http()
        .post('/v1/auth/apple')
        .send({ identityToken: 'forged.token.here' });
      expectError(res, 401, 'SOCIAL_SIGN_IN_FAILED');
    });
  });
});

describe('Auth: Google and Apple sign-in not configured (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    // The real services, with no client ids / bundle id (as in development).
    app = await createApp((b) =>
      b
        .overrideProvider(GoogleAuthService)
        .useValue(new GoogleAuthService([]))
        .overrideProvider(AppleAuthService)
        .useValue(new AppleAuthService({})),
    );
  });

  afterAll(async () => {
    await app.get(RedisService).client.flushdb();
    await app.close();
  });

  it('answers 503 SIGN_IN_METHOD_UNAVAILABLE for Google', async () => {
    const res = await request(app.getHttpServer())
      .post('/v1/auth/google')
      .send({ idToken: 'any.token.value' });
    expect(res.status).toBe(503);
    expect((res.body as ErrorBody).error).toEqual({
      code: 'SIGN_IN_METHOD_UNAVAILABLE',
      message:
        'Signing in with Google isn’t available right now. Please use your email and password.',
    });
  });

  it('answers 503 SIGN_IN_METHOD_UNAVAILABLE for Apple', async () => {
    const res = await request(app.getHttpServer())
      .post('/v1/auth/apple')
      .send({ identityToken: 'any.token.value' });
    expect(res.status).toBe(503);
    expect((res.body as ErrorBody).error.code).toBe(
      'SIGN_IN_METHOD_UNAVAILABLE',
    );
    expect((res.body as ErrorBody).error.message).toContain('Apple');
  });
});

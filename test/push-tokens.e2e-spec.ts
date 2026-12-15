import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import {
  MAX_PUSH_TOKENS_PER_USER,
  pushTokenSessionKey,
} from '../src/modules/notifications/push-token.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

/** Block 4.2: POST / DELETE /v1/me/push-token, sign-out and delete-account cleanup. */

jest.setTimeout(60_000);

const DOMAIN = '@push-tokens-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);

type ErrorBody = { error: { code: string; message: string } };
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let tokenCounter = 0;
/** A fresh, valid Expo token. */
const expoToken = (kind: 'Exponent' | 'Expo' = 'Exponent') =>
  `${kind}PushToken[${RUN}-${++tokenCounter}_abc]`;

describe('Push tokens (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const register = (access: string, body: unknown) =>
    http()
      .post('/v1/me/push-token')
      .set('Authorization', `Bearer ${access}`)
      .send(body as object);
  const remove = (access: string, body?: unknown) => {
    const req = http()
      .delete('/v1/me/push-token')
      .set('Authorization', `Bearer ${access}`);
    return body === undefined ? req : req.send(body as object);
  };
  const tokensOf = (userId: string) =>
    prisma.pushToken
      .findMany({ where: { userId }, orderBy: { lastSeenAt: 'asc' } })
      .then((rows) => rows.map((r) => r.token));

  /** A user (with a password) signed in on two phones. */
  async function newUser(): Promise<{
    userId: string;
    phoneA: string;
    phoneB: string;
  }> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Push Phone',
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    const auth = app.get(AuthService);
    const a = await auth.startSession(user, { platform: 'ios' });
    const b = await auth.startSession(user, { platform: 'android' });
    return { userId: user.id, phoneA: a.accessToken, phoneB: b.accessToken };
  }

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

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
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  it('registers a token (204), and registering it again changes nothing but lastSeenAt', async () => {
    const { userId, phoneA } = await newUser();
    const token = expoToken();

    const res = await register(phoneA, { token, platform: 'ios' });
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    const first = await prisma.pushToken.findUniqueOrThrow({
      where: { token },
    });
    expect(first).toMatchObject({ userId, platform: 'IOS' });

    await new Promise((r) => setTimeout(r, 10));
    await register(phoneA, { token, platform: 'ios' }).expect(204);
    const again = await prisma.pushToken.findUniqueOrThrow({
      where: { token },
    });
    expect(again.id).toBe(first.id);
    expect(again.lastSeenAt.getTime()).toBeGreaterThan(
      first.lastSeenAt.getTime(),
    );
    expect(await tokensOf(userId)).toEqual([token]);
  });

  it('accepts ExpoPushToken[…] and android', async () => {
    const { userId, phoneA } = await newUser();
    const token = expoToken('Expo');
    await register(phoneA, { token, platform: 'android' }).expect(204);
    expect(
      await prisma.pushToken.findUniqueOrThrow({ where: { token } }),
    ).toMatchObject({ userId, platform: 'ANDROID' });
  });

  it('a token registered by another user (shared or resold phone) moves to them', async () => {
    const a = await newUser();
    const b = await newUser();
    const token = expoToken();

    await register(a.phoneA, { token, platform: 'ios' }).expect(204);
    await register(b.phoneA, { token, platform: 'ios' }).expect(204);
    expect(await tokensOf(a.userId)).toEqual([]);
    expect(await tokensOf(b.userId)).toEqual([token]);

    // A's old session can no longer remove it: it isn't A's any more.
    await remove(a.phoneA, { token }).expect(204);
    await remove(a.phoneA).expect(204);
    expect(await tokensOf(b.userId)).toEqual([token]);
  });

  it('a new token on the same phone (session) replaces the old one; other phones keep theirs', async () => {
    const { userId, phoneA, phoneB } = await newUser();
    const oldA = expoToken();
    const tokenB = expoToken();
    const newA = expoToken();

    await register(phoneA, { token: oldA, platform: 'ios' }).expect(204);
    await register(phoneB, { token: tokenB, platform: 'android' }).expect(204);
    await register(phoneA, { token: newA, platform: 'ios' }).expect(204);

    expect((await tokensOf(userId)).sort()).toEqual([newA, tokenB].sort());
  });

  it('refuses tokens and platforms that are not Expo’s (400 VALIDATION_FAILED)', async () => {
    const { userId, phoneA } = await newUser();
    const bad: unknown[] = [
      {},
      { token: expoToken() },
      { platform: 'ios' },
      { token: 'not-a-token', platform: 'ios' },
      { token: 'ExponentPushToken[]', platform: 'ios' },
      { token: 'ExponentPushToken[a b]', platform: 'ios' },
      { token: 'fcm:abcdef', platform: 'android' },
      { token: `ExponentPushToken[${'a'.repeat(201)}]`, platform: 'ios' },
      { token: expoToken(), platform: 'web' },
      { token: expoToken(), platform: 'IOS' },
      { token: 123, platform: 'ios' },
    ];
    for (const body of bad) {
      const res = await register(phoneA, body);
      expect({ body, status: res.status, code: errorOf(res)?.code }).toEqual({
        body,
        status: 400,
        code: 'VALIDATION_FAILED',
      });
    }
    expect(await tokensOf(userId)).toEqual([]);

    const del = await remove(phoneA, { token: 'nope' });
    expect(errorOf(del)?.code).toBe('VALIDATION_FAILED');
  });

  it('needs a signed-in user', async () => {
    const res = await http()
      .post('/v1/me/push-token')
      .send({ token: expoToken(), platform: 'ios' });
    expect(res.status).toBe(401);
    expect((await http().delete('/v1/me/push-token')).status).toBe(401);
  });

  it('DELETE { token } removes it; repeating is fine', async () => {
    const { userId, phoneA, phoneB } = await newUser();
    const a = expoToken();
    const b = expoToken();
    await register(phoneA, { token: a, platform: 'ios' }).expect(204);
    await register(phoneB, { token: b, platform: 'android' }).expect(204);

    // Any of the user's phones may remove any of their tokens.
    await remove(phoneB, { token: a }).expect(204);
    await remove(phoneB, { token: a }).expect(204);
    expect(await tokensOf(userId)).toEqual([b]);
  });

  it('DELETE with no body removes this session’s token only', async () => {
    const { userId, phoneA, phoneB } = await newUser();
    const a = expoToken();
    const b = expoToken();
    await register(phoneA, { token: a, platform: 'ios' }).expect(204);
    await register(phoneB, { token: b, platform: 'android' }).expect(204);

    const res = await remove(phoneA);
    expect(res.status).toBe(204);
    expect(await tokensOf(userId)).toEqual([b]);
    // Nothing left for this session: still 204.
    await remove(phoneA).expect(204);
  });

  it('sign-out removes the token this session registered, not the other phone’s', async () => {
    const { userId, phoneA, phoneB } = await newUser();
    const a = expoToken();
    const b = expoToken();
    await register(phoneA, { token: a, platform: 'ios' }).expect(204);
    await register(phoneB, { token: b, platform: 'android' }).expect(204);

    await http()
      .post('/v1/auth/sign-out')
      .set('Authorization', `Bearer ${phoneA}`)
      .expect(204);
    expect(await tokensOf(userId)).toEqual([b]);
  });

  it('sign-out still works when the session’s token was already moved to someone else', async () => {
    const a = await newUser();
    const b = await newUser();
    const token = expoToken();
    await register(a.phoneA, { token, platform: 'ios' }).expect(204);
    await register(b.phoneA, { token, platform: 'ios' }).expect(204);

    await http()
      .post('/v1/auth/sign-out')
      .set('Authorization', `Bearer ${a.phoneA}`)
      .expect(204);
    expect(await tokensOf(b.userId)).toEqual([token]);
  });

  it(`keeps at most ${MAX_PUSH_TOKENS_PER_USER} tokens per user, dropping the least recently seen`, async () => {
    const { userId } = await newUser();
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const auth = app.get(AuthService);
    const tokens: string[] = [];
    for (let i = 0; i < MAX_PUSH_TOKENS_PER_USER + 2; i++) {
      // A phone each, so none replaces another.
      const phone = (await auth.startSession(user, {})).accessToken;
      const token = expoToken();
      tokens.push(token);
      await register(phone, { token, platform: 'ios' }).expect(204);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await tokensOf(userId)).toEqual(tokens.slice(2));
  });

  it('deleting the account removes its tokens', async () => {
    const { userId, phoneA, phoneB } = await newUser();
    const a = expoToken();
    await register(phoneA, { token: a, platform: 'ios' }).expect(204);
    await register(phoneB, { token: expoToken(), platform: 'ios' }).expect(204);
    expect(await tokensOf(userId)).toHaveLength(2);

    await http()
      .delete('/v1/me')
      .set('Authorization', `Bearer ${phoneA}`)
      .send({ password: PASSWORD })
      .expect(200);
    expect(await prisma.pushToken.count({ where: { userId } })).toBe(0);
    expect(await prisma.pushToken.count({ where: { token: a } })).toBe(0);
  });

  it('the session link lives in Redis with the session’s lifetime', async () => {
    const { phoneA } = await newUser();
    const token = expoToken();
    await register(phoneA, { token, platform: 'ios' }).expect(204);
    const keys = await redis.client.keys('lamba:push-token:session:*');
    const values = await Promise.all(
      keys.map((k) =>
        redis.client.get(k.replace(/^lamba:/, '')).then((v) => [k, v]),
      ),
    );
    const linked = values.find(([, v]) => v === token);
    expect(linked).toBeDefined();
    const sid = linked![0]!.replace('lamba:push-token:session:', '');
    expect(await redis.client.ttl(pushTokenSessionKey(sid))).toBeGreaterThan(
      29 * 24 * 60 * 60,
    );
  });
});

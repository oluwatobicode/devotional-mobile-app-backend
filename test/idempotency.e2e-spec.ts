import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Module,
  Post,
  type INestApplication,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ERROR } from '../src/common/constants/messages.config';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { CurrentUser } from '../src/common/decorators/current-user.decorator';
import { AppException } from '../src/common/errors/app.exception';
import { Idempotent } from '../src/common/idempotency/idempotent.decorator';
import {
  IDEMPOTENCY_TTL_SEC,
  idempotencyRedisKey,
} from '../src/common/idempotency/idempotency.rules';
import type { AuthContext } from '../src/common/types/request.types';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 4.0: @Idempotent() on a test-only controller (no product route uses
 * it yet; POST /circles will in 4.4), against the real Redis.
 */

jest.setTimeout(60_000);

const DOMAIN = '@idempotency-e2e.test';
const BASE = '/v1/test-idempotency';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type ErrorBody = { error: { code: string; message: string } };
type Thing = { id: string; name: string | null; n: number };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

/** What the test routes did, per user: how many things each one created. */
const created = new Map<string, number>();
let failNext: 'none' | 'crash' | 'conflict' = 'none';
let emptyCalls = 0;

@Controller('test-idempotency')
class IdempotencyTestController {
  @Post('things')
  @Idempotent()
  async create(
    @CurrentUser() auth: AuthContext,
    @Body() body: { name?: string; delayMs?: number },
  ): Promise<Thing> {
    if (body?.delayMs) await sleep(body.delayMs);
    if (failNext !== 'none') {
      const mode = failNext;
      failNext = 'none';
      if (mode === 'crash') throw new Error('the database fell over');
      throw new AppException(HttpStatus.CONFLICT, ERROR.CONFLICT);
    }
    const n = (created.get(auth.userId) ?? 0) + 1;
    created.set(auth.userId, n);
    return { id: randomUUID(), name: body?.name ?? null, n };
  }

  @Post('optional')
  @HttpCode(HttpStatus.OK)
  @Idempotent({ required: false })
  optional(): { id: string } {
    return { id: randomUUID() };
  }

  @Post('empty')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Idempotent()
  empty(): void {
    emptyCalls++;
  }
}

@Module({ controllers: [IdempotencyTestController] })
class IdempotencyTestModule {}

describe('Idempotency-Key (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const post = (
    token: string,
    path: string,
    body: object,
    key?: string,
  ): request.Test => {
    const req = http()
      .post(`${BASE}/${path}`)
      .set('Authorization', `Bearer ${token}`);
    if (key !== undefined) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const newKey = () => randomUUID();
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  async function newUser(): Promise<{ userId: string; token: string }> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Idem',
        passwordHash: null,
      }),
    });
    const session = await app.get(AuthService).startSession(user, {});
    return { userId: user.id, token: session.accessToken };
  }

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, IdempotencyTestModule],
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

  beforeEach(() => {
    failNext = 'none';
    // The crash test logs a 500 on purpose.
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('the same key twice creates one thing and returns the same response', async () => {
    const { userId, token } = await newUser();
    const key = newKey();

    const first = await post(token, 'things', { name: 'Family', size: 2 }, key);
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const thing = dataOf<Thing>(first);
    expect(typeof thing.id).toBe('string');
    expect(thing).toMatchObject({ name: 'Family', n: 1 });

    // Same body in a different key order still counts as the same request.
    const second = await post(
      token,
      'things',
      { size: 2, name: 'Family' },
      key,
    );
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(created.get(userId)).toBe(1);

    // Kept encrypted with the caller's key: Redis never holds the body in plain text
    // (responses can carry testimonies and requests).
    const stored = await redis.client.get(
      idempotencyRedisKey(userId, 'POST', `${BASE}/things`, key),
    );
    expect(stored).toContain('"sealed"');
    expect(stored).not.toContain('Family');
    expect(stored).not.toContain(thing.id);

    // A new key is a new thing.
    const third = await post(token, 'things', { name: 'Family' }, newKey());
    expect(dataOf<Thing>(third).n).toBe(2);
    expect(created.get(userId)).toBe(2);
  });

  it('kept for 24 hours; once expired the key runs again', async () => {
    const { userId, token } = await newUser();
    const key = newKey();
    const first = await post(token, 'things', { name: 'A' }, key).expect(201);

    const redisKey = idempotencyRedisKey(userId, 'POST', `${BASE}/things`, key);
    const ttl = await redis.client.ttl(redisKey);
    expect(ttl).toBeGreaterThan(IDEMPOTENCY_TTL_SEC - 60);
    expect(ttl).toBeLessThanOrEqual(IDEMPOTENCY_TTL_SEC);

    // Fast-forward: make the record expire now.
    await redis.client.pexpire(redisKey, 1);
    await sleep(20);

    const again = await post(token, 'things', { name: 'A' }, key).expect(201);
    expect(again.headers['idempotent-replayed']).toBeUndefined();
    expect(dataOf<Thing>(again).id).not.toBe(dataOf<Thing>(first).id);
    expect(created.get(userId)).toBe(2);
  });

  it('parallel requests with one key: one runs, the rest wait (409) or get its answer', async () => {
    const { userId, token } = await newUser();
    const key = newKey();
    const body = { name: 'Race', delayMs: 300 };

    const results = await Promise.all(
      Array.from({ length: 6 }, () => post(token, 'things', body, key)),
    );

    expect(created.get(userId)).toBe(1);
    const ran = results.filter(
      (r) => r.status === 201 && !r.headers['idempotent-replayed'],
    );
    expect(ran).toHaveLength(1);
    const winner = dataOf<Thing>(ran[0]);
    for (const r of results) {
      if (r === ran[0]) continue;
      if (r.status === 201) {
        expect(dataOf<Thing>(r)).toEqual(winner);
      } else {
        expectError(r, 409, 'REQUEST_IN_PROGRESS');
      }
    }
    expect(results.some((r) => r.status === 409)).toBe(true);

    // After it finished, a retry gets the stored answer.
    const retry = await post(token, 'things', body, key).expect(201);
    expect(dataOf<Thing>(retry)).toEqual(winner);
    expect(created.get(userId)).toBe(1);
  });

  it('the same key with a different body is 422 IDEMPOTENCY_KEY_REUSED, never the old answer', async () => {
    const { userId, token } = await newUser();
    const key = newKey();
    await post(token, 'things', { name: 'First' }, key).expect(201);

    const reused = await post(token, 'things', { name: 'Second' }, key);
    expectError(reused, 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(errorOf(reused).message).toBe(ERROR.IDEMPOTENCY_KEY_REUSED.message);
    expect(reused.body).not.toHaveProperty('data');

    // Different query string: also a different request.
    const withQuery = await http()
      .post(`${BASE}/things?x=1`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({ name: 'First' });
    expectError(withQuery, 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(created.get(userId)).toBe(1);

    // While the first is still running, a different body is refused too.
    const slowKey = newKey();
    const slow = post(token, 'things', { name: 'Slow', delayMs: 300 }, slowKey);
    const slowDone = slow.then((r) => r);
    await sleep(100);
    expectError(
      await post(token, 'things', { name: 'Other' }, slowKey),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    expect((await slowDone).status).toBe(201);
  });

  it('two people with the same key do not collide', async () => {
    const a = await newUser();
    const b = await newUser();
    const key = newKey();

    const ra = await post(a.token, 'things', { name: 'Same' }, key).expect(201);
    const rb = await post(b.token, 'things', { name: 'Same' }, key).expect(201);
    expect(rb.headers['idempotent-replayed']).toBeUndefined();
    expect(dataOf<Thing>(ra).id).not.toBe(dataOf<Thing>(rb).id);
    expect(created.get(a.userId)).toBe(1);
    expect(created.get(b.userId)).toBe(1);
  });

  it('a 5xx is not kept: a retry with the same key runs and succeeds', async () => {
    const { userId, token } = await newUser();
    const key = newKey();

    failNext = 'crash';
    expectError(
      await post(token, 'things', { name: 'X' }, key),
      500,
      'INTERNAL',
    );

    const retry = await post(token, 'things', { name: 'X' }, key).expect(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(created.get(userId)).toBe(1);
    // And now that success is what's kept.
    const replay = await post(token, 'things', { name: 'X' }, key).expect(201);
    expect(replay.body).toEqual(retry.body);
  });

  it('a 4xx is not kept either: the retry runs again', async () => {
    const { userId, token } = await newUser();
    const key = newKey();

    failNext = 'conflict';
    expectError(
      await post(token, 'things', { name: 'Y' }, key),
      409,
      'CONFLICT',
    );
    await post(token, 'things', { name: 'Y' }, key).expect(201);
    expect(created.get(userId)).toBe(1);
  });

  it('the header is required, and checked', async () => {
    const { userId, token } = await newUser();

    expectError(
      await post(token, 'things', { name: 'Z' }),
      400,
      'IDEMPOTENCY_KEY_INVALID',
    );
    for (const bad of [
      'short',
      'a'.repeat(129),
      'has spaces in it',
      'a.b.c.d.e',
    ]) {
      expectError(
        await post(token, 'things', { name: 'Z' }, bad),
        400,
        'IDEMPOTENCY_KEY_INVALID',
      );
    }
    expect(created.get(userId)).toBeUndefined();

    // Needs a signed-in user before anything else.
    const anon = await http()
      .post(`${BASE}/things`)
      .set('Idempotency-Key', newKey())
      .send({});
    expectError(anon, 401, 'UNAUTHORIZED');
  });

  it('@Idempotent({ required: false }) runs without a key, and dedupes with one', async () => {
    const { token } = await newUser();
    const a = await post(token, 'optional', {}).expect(200);
    const b = await post(token, 'optional', {}).expect(200);
    expect(dataOf<{ id: string }>(a).id).not.toBe(dataOf<{ id: string }>(b).id);

    const key = newKey();
    const c = await post(token, 'optional', {}, key).expect(200);
    const d = await post(token, 'optional', {}, key).expect(200);
    expect(d.body).toEqual(c.body);
  });

  it('a 204 is replayed as a 204 with no body', async () => {
    const { token } = await newUser();
    const key = newKey();
    const before = emptyCalls;
    const first = await post(token, 'empty', {}, key).expect(204);
    const second = await post(token, 'empty', {}, key).expect(204);
    expect(first.text).toBe('');
    expect(second.text).toBe('');
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(emptyCalls).toBe(before + 1);
  });
});

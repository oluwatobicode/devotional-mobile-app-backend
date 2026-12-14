import { Controller, Get, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { SkipThrottle } from '@nestjs/throttler';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { Public } from '../src/common/decorators/public.decorator';
import { AppStatusService } from '../src/modules/app-status/app-status.service';
import {
  APP_STATUS_SETTING_KEY,
  AppStatusSetting,
  FALLBACK_APP_STATUS,
} from '../src/modules/app-status/dto/app-status.dto';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';

/** Routes that only exist in these tests. */
@Controller('test-app-status')
class TestRoutesController {
  /** An ordinary route: blocked during maintenance. */
  @Get('ping')
  @Public()
  @SkipThrottle()
  ping(): { pong: true } {
    return { pong: true };
  }

  /** An ordinary route under the default 120 a minute limit. */
  @Get('throttled')
  @Public()
  throttled(): { pong: true } {
    return { pong: true };
  }
}

const STORED: AppStatusSetting = {
  minVersion: '2.0.0',
  maintenance: false,
  message: null,
  statusUrl: 'https://status.example.com',
  ios: { storeUrl: 'https://apps.apple.com/app/id0000000000' },
  android: {
    storeUrl: 'https://play.google.com/store/apps/details?id=app.lamba',
    statusUrl: 'https://status.example.com/android',
  },
};

/** The `data` of a `{ data }` response. */
const dataOf = (res: request.Response): unknown =>
  (res.body as { data: unknown }).data;

async function createApp(
  build?: (b: ReturnType<typeof Test.createTestingModule>) => void,
): Promise<INestApplication<App>> {
  const builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: [TestRoutesController],
  });
  build?.(builder);
  const moduleFixture: TestingModule = await builder.compile();
  const app = moduleFixture.createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  return app;
}

describe('App status (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let appStatus: AppStatusService;

  /** Writes the setting the way the admin panel will, then drops the caches. */
  async function setStatus(value: AppStatusSetting): Promise<void> {
    await prisma.appSetting.upsert({
      where: { key: APP_STATUS_SETTING_KEY },
      create: { key: APP_STATUS_SETTING_KEY, value },
      update: { value },
    });
    await appStatus.invalidate();
  }

  beforeAll(async () => {
    app = await createApp();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    appStatus = app.get(AppStatusService);
    await redis.client.flushdb();
    await setStatus(STORED);
  });

  afterAll(async () => {
    await setStatus({ ...FALLBACK_APP_STATUS });
    await app.close();
  });

  it('GET /v1/app-status returns the app’s AppStatusResponse in { data }, cacheable for a minute', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/app-status')
      .expect(200);

    expect(res.body).toEqual({
      data: {
        minVersion: '2.0.0',
        maintenance: false,
        message: null,
        statusUrl: 'https://status.example.com',
      },
    });
    expect(res.headers['cache-control']).toBe('public, max-age=60');
  });

  it('caches the value in Redis', async () => {
    await request(app.getHttpServer()).get('/v1/app-status').expect(200);
    const cached = await redis.client.get('cache:app-status');
    expect(cached && JSON.parse(cached)).toEqual(STORED);
  });

  it('?platform= picks that platform’s store and status links', async () => {
    const ios = await request(app.getHttpServer())
      .get('/v1/app-status?platform=ios')
      .expect(200);
    expect(dataOf(ios)).toEqual({
      minVersion: '2.0.0',
      maintenance: false,
      message: null,
      storeUrl: 'https://apps.apple.com/app/id0000000000',
      statusUrl: 'https://status.example.com',
    });

    const android = await request(app.getHttpServer())
      .get('/v1/app-status?platform=android')
      .expect(200);
    expect(dataOf(android)).toEqual({
      minVersion: '2.0.0',
      maintenance: false,
      message: null,
      storeUrl: 'https://play.google.com/store/apps/details?id=app.lamba',
      statusUrl: 'https://status.example.com/android',
    });
  });

  it('an unknown platform is answered like no platform (never a 400)', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/app-status?platform=web')
      .expect(200);
    expect(dataOf(res)).toEqual({
      minVersion: '2.0.0',
      maintenance: false,
      message: null,
      statusUrl: 'https://status.example.com',
    });
  });

  describe('maintenance on', () => {
    const message = 'Scheduled maintenance until 2:00 AM WAT.';

    beforeAll(() => setStatus({ ...STORED, maintenance: true, message }));
    afterAll(() => setStatus(STORED));

    it('other routes return 503 MAINTENANCE with the stored message', () => {
      return request(app.getHttpServer())
        .get('/v1/test-app-status/ping')
        .expect(503)
        .expect({ error: { code: 'MAINTENANCE', message } });
    });

    it('GET /v1/app-status still answers, with maintenance: true', async () => {
      const res = await request(app.getHttpServer())
        .get('/v1/app-status?platform=android')
        .expect(200);
      expect(dataOf(res)).toMatchObject({
        maintenance: true,
        message,
        statusUrl: 'https://status.example.com/android',
      });
    });

    it('GET /v1/health still answers', () => {
      return request(app.getHttpServer()).get('/v1/health').expect(200);
    });

    it('without a stored message, the 503 uses the friendly default', async () => {
      await setStatus({ ...STORED, maintenance: true, message: null });
      await request(app.getHttpServer())
        .get('/v1/test-app-status/ping')
        .expect(503)
        .expect({
          error: {
            code: 'MAINTENANCE',
            message: 'Lamb is getting a trim. We’ll be back shortly.',
          },
        });
    });
  });

  it('routes open again once maintenance is off', () => {
    return request(app.getHttpServer())
      .get('/v1/test-app-status/ping')
      .expect(200)
      .expect({ data: { pong: true } });
  });

  describe('rate limit', () => {
    beforeAll(async () => {
      await redis.client.flushdb();
    });

    it('the 121st request in a minute to a throttled route returns 429 RATE_LIMITED', async () => {
      const server = app.getHttpServer();
      for (let i = 1; i <= 120; i++) {
        const res = await request(server).get('/v1/test-app-status/throttled');
        expect(res.status).toBe(200);
      }

      await request(server)
        .get('/v1/test-app-status/throttled')
        .expect(429)
        .expect({
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many tries. Please wait a moment and try again.',
          },
        });

      // Counted in Redis, under the app prefix, so limits hold across instances.
      const keys = await redis.client.keys(`${REDIS_KEY_PREFIX}*`);
      expect(keys.length).toBeGreaterThan(0);
    });

    it('GET /v1/app-status is not rate limited', async () => {
      const server = app.getHttpServer();
      for (let i = 1; i <= 125; i++) {
        const res = await request(server).get('/v1/app-status');
        expect(res.status).toBe(200);
      }
    });
  });
});

const postgresDown = (): Promise<never> =>
  Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432'));

describe('App status with Postgres and Redis down (e2e)', () => {
  let app: INestApplication<App>;
  let deadRedis: Redis;

  beforeAll(async () => {
    // Redis: a real client pointed at a port nothing listens on, so every
    // command fails fast. Postgres: a stand-in whose queries all fail (a real
    // client on a dead port leaves timers behind that keep Jest running).
    deadRedis = new Redis('redis://127.0.0.1:1', {
      keyPrefix: REDIS_KEY_PREFIX,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    deadRedis.on('error', () => undefined);
    // Let the one connection attempt fail, so commands are refused at once.
    await deadRedis.connect().catch(() => undefined);

    app = await createApp((b) => {
      b.overrideProvider(PrismaService).useValue({
        appSetting: { findUnique: postgresDown },
        $queryRaw: postgresDown,
      });
      b.overrideProvider(RedisService).useValue({
        client: deadRedis,
        ping: () => Promise.reject(new Error('redis down')),
      });
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /v1/app-status returns the static fallback with 200', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/app-status?platform=ios')
      .expect(200);
    expect(res.body).toEqual({
      data: { minVersion: '0.0.0', maintenance: false, message: null },
    });
  });

  it('the maintenance guard fails open: other routes are not blocked', () => {
    return request(app.getHttpServer())
      .get('/v1/test-app-status/ping')
      .expect(200);
  });

  it('health reports the outage', () => {
    return request(app.getHttpServer()).get('/v1/health').expect(503);
  });

  it('a throttled route is let through (the rate limiter fails open)', () => {
    return request(app.getHttpServer())
      .get('/v1/test-app-status/throttled')
      .expect(200);
  });
});

describe('Health with Postgres and Redis hanging (e2e)', () => {
  let app: INestApplication<App>;
  let deadRedis: Redis;
  const never = (): Promise<never> => new Promise<never>(() => undefined);

  beforeAll(async () => {
    deadRedis = new Redis('redis://127.0.0.1:1', {
      keyPrefix: REDIS_KEY_PREFIX,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    deadRedis.on('error', () => undefined);
    await deadRedis.connect().catch(() => undefined);

    app = await createApp((b) => {
      b.overrideProvider(PrismaService).useValue({
        appSetting: { findUnique: never },
        $queryRaw: never,
      });
      b.overrideProvider(RedisService).useValue({
        client: deadRedis,
        ping: never, // Redis accepts the connection but never answers
      });
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 503 within about a second instead of hanging', async () => {
    const started = Date.now();
    const res = await request(app.getHttpServer())
      .get('/v1/health')
      .expect(503);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(
      (res.body as { error: { message: string } }).error.message,
    ).toContain('db: down, redis: down');
  });
});

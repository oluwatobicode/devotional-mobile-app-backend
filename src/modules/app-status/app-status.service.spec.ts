import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import {
  APP_STATUS_CACHE_KEY,
  AppStatusService,
  FAILURE_TTL_MS,
  MEMORY_TTL_MS,
  toResponse,
} from './app-status.service';
import { AppStatusSetting, FALLBACK_APP_STATUS } from './dto/app-status.dto';

const STORED: AppStatusSetting = {
  minVersion: '2.0.0',
  maintenance: false,
  message: null,
  statusUrl: 'https://status.example.com',
  ios: { storeUrl: 'https://apps.apple.com/app/id1' },
  android: {
    storeUrl: 'https://play.google.com/store/apps/details?id=x',
    statusUrl: 'https://status.example.com/android',
  },
};

const down = () => Promise.reject(new Error('down'));

function setup() {
  let row: { value: unknown } | null = { value: STORED };
  const db = { findUnique: jest.fn(() => Promise.resolve(row)) };
  const store = new Map<string, string>();
  const redis = {
    get: jest.fn((k: string) => Promise.resolve(store.get(k) ?? null)),
    set: jest.fn((k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve('OK');
    }),
    del: jest.fn((k: string) => Promise.resolve(store.delete(k) ? 1 : 0)),
  };
  const service = new AppStatusService(
    { appSetting: db } as unknown as PrismaService,
    { client: redis } as unknown as RedisService,
  );
  const setRow = (value: unknown) => {
    row = value === null ? null : { value };
  };
  return { service, db, redis, store, setRow };
}

/** Lets fire-and-forget work (background refresh, Redis write) finish. */
const flush = () => new Promise((r) => setImmediate(r));

describe('AppStatusService', () => {
  let now: number;

  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads Postgres once, then serves from memory for 30 s', async () => {
    const { service, db, redis } = setup();

    await expect(service.getSetting()).resolves.toEqual(STORED);
    await flush();
    now += MEMORY_TTL_MS - 1;
    await expect(service.getSetting()).resolves.toEqual(STORED);

    expect(db.findUnique).toHaveBeenCalledTimes(1);
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(
      APP_STATUS_CACHE_KEY,
      JSON.stringify(STORED),
      'EX',
      30,
    );
  });

  it('uses the Redis copy without touching Postgres', async () => {
    const { service, db, store } = setup();
    store.set(
      APP_STATUS_CACHE_KEY,
      JSON.stringify({ ...STORED, maintenance: true }),
    );

    await expect(service.getSetting()).resolves.toMatchObject({
      maintenance: true,
    });
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('shares one load between requests that arrive together', async () => {
    const { service, db } = setup();
    await Promise.all([
      service.getSetting(),
      service.getSetting(),
      service.getSetting(),
    ]);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('serves the expired copy at once and refreshes in the background', async () => {
    const { service, db, setRow, store } = setup();
    await service.getSetting();
    await flush();

    setRow({ ...STORED, maintenance: true });
    store.clear();
    now += MEMORY_TTL_MS + 1;

    await expect(service.getSetting()).resolves.toMatchObject({
      maintenance: false,
    });
    await flush();
    await expect(service.getSetting()).resolves.toMatchObject({
      maintenance: true,
    });
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('returns the static fallback when Postgres and Redis both fail', async () => {
    const { service, db, redis } = setup();
    redis.get.mockImplementation(down);
    db.findUnique.mockImplementation(down);

    await expect(service.getSetting()).resolves.toEqual(FALLBACK_APP_STATUS);
  });

  it('keeps serving the last good value when the stores go down', async () => {
    const { service, db, redis } = setup();
    await service.getSetting();
    await flush();

    redis.get.mockImplementation(down);
    db.findUnique.mockImplementation(down);
    now += MEMORY_TTL_MS + 1;
    await service.getSetting();
    await flush();

    await expect(service.getSetting()).resolves.toEqual(STORED);
  });

  it('retries sooner after a failure', async () => {
    const { service, db, redis } = setup();
    redis.get.mockImplementation(down);
    db.findUnique.mockImplementation(down);
    await service.getSetting();

    db.findUnique.mockImplementation(() => Promise.resolve({ value: STORED }));
    now += FAILURE_TTL_MS + 1;
    await service.getSetting(); // stale fallback, refresh starts
    await flush();

    await expect(service.getSetting()).resolves.toEqual(STORED);
  });

  it('serves the fallback when there is no row or the row is invalid', async () => {
    const missing = setup();
    missing.setRow(null);
    await expect(missing.service.getSetting()).resolves.toEqual(
      FALLBACK_APP_STATUS,
    );

    const invalid = setup();
    invalid.setRow({ minVersion: 'two', maintenance: 'yes' });
    await expect(invalid.service.getSetting()).resolves.toEqual(
      FALLBACK_APP_STATUS,
    );
  });

  it('ignores a corrupt Redis copy and reads Postgres', async () => {
    const { service, db, store } = setup();
    store.set(APP_STATUS_CACHE_KEY, '{not json');
    await expect(service.getSetting()).resolves.toEqual(STORED);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('invalidate() drops memory and Redis, so the next read sees the change', async () => {
    const { service, setRow, store } = setup();
    await service.getSetting();
    await flush();
    expect(store.has(APP_STATUS_CACHE_KEY)).toBe(true);

    setRow({ ...STORED, maintenance: true });
    await service.invalidate();

    expect(store.has(APP_STATUS_CACHE_KEY)).toBe(false);
    await expect(service.getSetting()).resolves.toMatchObject({
      maintenance: true,
    });
  });
});

describe('toResponse', () => {
  it('without a platform: shared status page, no store link', () => {
    expect(toResponse(STORED)).toEqual({
      minVersion: '2.0.0',
      maintenance: false,
      message: null,
      statusUrl: 'https://status.example.com',
    });
  });

  it('picks the platform’s links, falling back to the shared status page', () => {
    expect(toResponse(STORED, 'ios')).toEqual({
      minVersion: '2.0.0',
      maintenance: false,
      message: null,
      storeUrl: 'https://apps.apple.com/app/id1',
      statusUrl: 'https://status.example.com',
    });
    expect(toResponse(STORED, 'android')).toMatchObject({
      storeUrl: 'https://play.google.com/store/apps/details?id=x',
      statusUrl: 'https://status.example.com/android',
    });
  });

  it('leaves out links that are not set (never null)', () => {
    const res = toResponse(FALLBACK_APP_STATUS, 'ios');
    expect(res).toEqual({
      minVersion: '0.0.0',
      maintenance: false,
      message: null,
    });
    expect('storeUrl' in res).toBe(false);
  });
});

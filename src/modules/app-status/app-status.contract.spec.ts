import { Logger } from '@nestjs/common';
import {
  decideAppStatus,
  type AppStatusResponse as AppSideResponse,
} from '../../../test/fixtures/lamb-app-contract';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import {
  APP_STATUS_CACHE_KEY,
  AppStatusService,
  toResponse,
} from './app-status.service';
import {
  AppStatusSetting,
  appStatusSettingSchema,
  FALLBACK_APP_STATUS,
} from './dto/app-status.dto';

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

/** The server's response, typed as the app types it (compile-time contract). */
const asApp = (res: ReturnType<typeof toResponse>): AppSideResponse => res;

describe('app status: server response → the app’s decideAppStatus()', () => {
  it.each([
    // [app version, minVersion, expected kind]
    ['1.9.9', '2.0.0', 'update'],
    ['2.0.0', '2.0.0', 'ok'],
    ['2.0.1', '2.0.0', 'ok'],
    ['10.0.0', '9.9.9', 'ok'],
    ['1.10.0', '1.9.0', 'ok'],
    ['2.0.0', '2', 'ok'],
    ['1.99', '2', 'update'],
    ['2.0', '2.0.0', 'ok'],
  ])('app %s with minVersion %s → %s', (current, minVersion, kind) => {
    const setting = appStatusSettingSchema.parse({ ...STORED, minVersion });
    expect(decideAppStatus(asApp(toResponse(setting)), current).kind).toBe(
      kind,
    );
  });

  it('an update carries the platform’s store link', () => {
    const setting = { ...STORED, minVersion: '3.0.0' };
    expect(decideAppStatus(toResponse(setting, 'ios'), '2.5.0')).toEqual({
      kind: 'update',
      current: '2.5.0',
      required: '3.0.0',
      storeUrl: 'https://apps.apple.com/app/id1',
    });
    expect(decideAppStatus(toResponse(setting, 'android'), '2.5.0')).toEqual({
      kind: 'update',
      current: '2.5.0',
      required: '3.0.0',
      storeUrl: 'https://play.google.com/store/apps/details?id=x',
    });
  });

  it('maintenance wins over an update and carries the platform’s status page', () => {
    const setting = {
      ...STORED,
      minVersion: '9.0.0',
      maintenance: true,
      message: 'Back at 2 AM.',
    };
    expect(decideAppStatus(toResponse(setting, 'android'), '1.0.0')).toEqual({
      kind: 'maintenance',
      message: 'Back at 2 AM.',
      statusUrl: 'https://status.example.com/android',
    });
    expect(decideAppStatus(toResponse(setting), '1.0.0')).toEqual({
      kind: 'maintenance',
      message: 'Back at 2 AM.',
      statusUrl: 'https://status.example.com',
    });
  });

  it('the static fallback never blocks any app version', () => {
    for (const v of ['0.0.1', '1.0.0', '2.0.0', '99.0.0']) {
      expect(decideAppStatus(toResponse(FALLBACK_APP_STATUS), v)).toEqual({
        kind: 'ok',
      });
    }
  });

  it('every minVersion the schema accepts is one the app can compare', () => {
    for (const minVersion of ['2', '2.1', '2.1.3', '0.0.0', '10.20.30']) {
      const parsed = appStatusSettingSchema.parse({ ...STORED, minVersion });
      const parts = parsed.minVersion.split('.').map(Number);
      expect(parts.every(Number.isInteger)).toBe(true);
    }
    for (const minVersion of ['2.0.0-beta', 'v2', '2..0', '', '2.0.0.0']) {
      expect(
        appStatusSettingSchema.safeParse({ ...STORED, minVersion }).success,
      ).toBe(false);
    }
  });

  it('responses have no null links and only the app’s keys', () => {
    const allowed = [
      'minVersion',
      'maintenance',
      'message',
      'storeUrl',
      'statusUrl',
    ];
    for (const setting of [STORED, FALLBACK_APP_STATUS]) {
      for (const platform of [undefined, 'ios', 'android'] as const) {
        const res = toResponse(setting, platform) as Record<string, unknown>;
        for (const [key, value] of Object.entries(res)) {
          expect(allowed).toContain(key);
          if (key !== 'message') expect(value).not.toBeNull();
        }
      }
    }
  });

  it.each(['', '   ', '\n\t'])(
    'a blank maintenance message %j still turns maintenance on (treated as null)',
    (message) => {
      const parsed = appStatusSettingSchema.safeParse({
        ...STORED,
        maintenance: true,
        message,
      });
      expect(parsed.success).toBe(true);
      expect(parsed.data).toMatchObject({ maintenance: true, message: null });
      expect(decideAppStatus(toResponse(parsed.data!), '9.0.0')).toMatchObject({
        kind: 'maintenance',
      });
    },
  );

  it('a real message is kept, trimmed', () => {
    expect(
      appStatusSettingSchema.parse({ ...STORED, message: '  Back at 2 AM. ' })
        .message,
    ).toBe('Back at 2 AM.');
  });
});

describe('AppStatusService.invalidate() while a load is in flight', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  function setup() {
    let releaseOld!: (row: { value: unknown }) => void;
    const oldRead = new Promise<{ value: unknown }>((resolve) => {
      releaseOld = resolve;
    });
    const newValue = { ...STORED, maintenance: true, message: 'Down.' };
    const db = {
      findUnique: jest
        .fn<Promise<{ value: unknown }>, []>()
        .mockImplementationOnce(() => oldRead)
        .mockImplementation(() => Promise.resolve({ value: newValue })),
    };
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
    return { service, store, releaseOld };
  }

  it('the next read after invalidate() sees the new value, not the in-flight old one', async () => {
    const { service, releaseOld } = setup();

    const before = service.getSetting(); // starts a load, blocked on Postgres
    await new Promise((r) => setImmediate(r));
    await service.invalidate(); // admin turned maintenance on
    const after = service.getSetting();

    releaseOld({ value: STORED }); // the old read finishes now
    await before;
    await expect(after).resolves.toMatchObject({ maintenance: true });
  });

  it('an in-flight old load does not write the old value back to Redis or memory after invalidate()', async () => {
    const { service, store, releaseOld } = setup();

    const before = service.getSetting();
    await new Promise((r) => setImmediate(r));
    await service.invalidate();
    releaseOld({ value: STORED });
    await before;
    await new Promise((r) => setImmediate(r));

    const raw = store.get(APP_STATUS_CACHE_KEY);
    expect(raw && (JSON.parse(raw) as AppStatusSetting).maintenance).not.toBe(
      false,
    );
    // Nor in memory: the next read loads the new value.
    await expect(service.getSetting()).resolves.toMatchObject({
      maintenance: true,
    });
  });
});

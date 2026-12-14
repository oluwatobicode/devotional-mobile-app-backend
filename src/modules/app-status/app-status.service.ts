import { Injectable, Logger } from '@nestjs/common';
import { withTimeout as raceTimeout } from '../../common/utils/timeout';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import type { AppStatusResponse, Platform } from '../../types/app-status.types';
import {
  APP_STATUS_SETTING_KEY,
  AppStatusSetting,
  FALLBACK_APP_STATUS,
  appStatusSettingSchema,
} from './dto/app-status.dto';

/** Redis key (the client adds the `lamba:` prefix). */
export const APP_STATUS_CACHE_KEY = 'cache:app-status';

/** How long this instance trusts its in-memory copy. */
export const MEMORY_TTL_MS = 30_000;
/** How long the shared Redis copy lives. */
export const REDIS_TTL_SECONDS = 30;
/** After a failed read, retry sooner than a normal refresh. */
export const FAILURE_TTL_MS = 5_000;
/** A read from Redis or Postgres that takes longer counts as failed. */
export const READ_TIMEOUT_MS = 1_500;

interface Cached {
  value: AppStatusSetting;
  expiresAt: number;
}

/**
 * Reads the `app_status` setting: memory (30 s) → Redis (30 s) → Postgres.
 *
 * Never throws. When the stores can't be read it serves the last value it
 * read, or FALLBACK_APP_STATUS. Once a value is cached, callers never wait:
 * an expired copy is returned while a refresh runs in the background.
 * The maintenance guard calls this on every request, so that matters.
 */
@Injectable()
export class AppStatusService {
  private readonly logger = new Logger(AppStatusService.name);
  private cached?: Cached;
  private lastGood?: AppStatusSetting;
  private loading?: Promise<AppStatusSetting>;
  /**
   * Bumped by invalidate(). A load that started under an older generation
   * still answers its own callers but never caches or writes its value.
   */
  private generation = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async getStatus(platform?: Platform): Promise<AppStatusResponse> {
    return toResponse(await this.getSetting(), platform);
  }

  getSetting(): Promise<AppStatusSetting> {
    const cached = this.cached;
    if (cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.value);
    }
    const loading = this.refresh();
    return cached ? Promise.resolve(cached.value) : loading;
  }

  /**
   * Drops the cached copies, so the next read goes to Postgres. Call after
   * changing the setting (admin panel). Other API instances catch up within
   * MEMORY_TTL_MS.
   */
  async invalidate(): Promise<void> {
    this.generation++;
    this.cached = undefined;
    this.loading = undefined;
    try {
      await withTimeout(this.redis.client.del(APP_STATUS_CACHE_KEY));
    } catch (err) {
      this.logger.warn(`Could not clear the Redis copy: ${describe(err)}`);
    }
  }

  /** One load at a time, however many requests arrive while it runs. */
  private refresh(): Promise<AppStatusSetting> {
    if (!this.loading) {
      const loading = this.load(this.generation).finally(() => {
        if (this.loading === loading) this.loading = undefined;
      });
      this.loading = loading;
    }
    return this.loading;
  }

  private async load(generation: number): Promise<AppStatusSetting> {
    const current = () => generation === this.generation;

    const fromRedis = await this.readRedis();
    if (fromRedis) return this.remember(fromRedis, MEMORY_TTL_MS, current());

    const fromDb = await this.readDb();
    if (fromDb) {
      if (current()) void this.writeRedis(fromDb);
      return this.remember(fromDb, MEMORY_TTL_MS, current());
    }

    const value = this.lastGood ?? FALLBACK_APP_STATUS;
    if (current()) {
      this.cached = { value, expiresAt: Date.now() + FAILURE_TTL_MS };
    }
    return value;
  }

  /** Caches `value` unless invalidate() ran since the load started. */
  private remember(
    value: AppStatusSetting,
    ttlMs: number,
    current: boolean,
  ): AppStatusSetting {
    if (!current) return value;
    this.lastGood = value;
    this.cached = { value, expiresAt: Date.now() + ttlMs };
    return value;
  }

  private async readRedis(): Promise<AppStatusSetting | null> {
    try {
      const raw = await withTimeout(
        this.redis.client.get(APP_STATUS_CACHE_KEY),
      );
      if (raw === null) return null;
      const parsed = appStatusSettingSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (err) {
      this.logger.warn(`Redis read failed: ${describe(err)}`);
      return null;
    }
  }

  private async writeRedis(value: AppStatusSetting): Promise<void> {
    try {
      await withTimeout(
        this.redis.client.set(
          APP_STATUS_CACHE_KEY,
          JSON.stringify(value),
          'EX',
          REDIS_TTL_SECONDS,
        ),
      );
    } catch (err) {
      this.logger.warn(`Redis write failed: ${describe(err)}`);
    }
  }

  /** The stored setting, FALLBACK if there is no row, null if it can't be read. */
  private async readDb(): Promise<AppStatusSetting | null> {
    let row: { value: unknown } | null;
    try {
      row = await withTimeout(
        this.prisma.appSetting.findUnique({
          where: { key: APP_STATUS_SETTING_KEY },
          select: { value: true },
        }),
      );
    } catch (err) {
      this.logger.warn(`Postgres read failed: ${describe(err)}`);
      return null;
    }

    if (!row) {
      this.logger.warn(
        `No "${APP_STATUS_SETTING_KEY}" setting; serving the default. Run the seed.`,
      );
      return FALLBACK_APP_STATUS;
    }

    const parsed = appStatusSettingSchema.safeParse(row.value);
    if (!parsed.success) {
      this.logger.error(
        `The "${APP_STATUS_SETTING_KEY}" setting is invalid: ${parsed.error.message}`,
      );
      return null;
    }
    return parsed.data;
  }
}

/** Builds the app's response. A platform's own links win over shared ones. */
export function toResponse(
  setting: AppStatusSetting,
  platform?: Platform,
): AppStatusResponse {
  const links = platform ? setting[platform] : undefined;
  const storeUrl = links?.storeUrl;
  const statusUrl = links?.statusUrl ?? setting.statusUrl;

  return {
    minVersion: setting.minVersion,
    maintenance: setting.maintenance,
    message: setting.message,
    ...(storeUrl && { storeUrl }),
    ...(statusUrl && { statusUrl }),
  };
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return raceTimeout(promise, READ_TIMEOUT_MS);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

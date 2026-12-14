import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { env } from '../config/env.validation';

/** Every app key lives under this prefix, e.g. `lamba:session:{sid}`. */
export const REDIS_KEY_PREFIX = 'lamba:';

/**
 * Fail fast when Redis is slow or down, so callers (rate limiter, app-status
 * cache, sync lock) fall back at once instead of hanging the request. The
 * client keeps reconnecting in the background (ioredis default).
 */
export const REDIS_CLIENT_OPTIONS = {
  commandTimeout: 500,
  maxRetriesPerRequest: 1,
  connectTimeout: 3_000,
} as const;

@Injectable()
export class RedisService implements OnModuleDestroy {
  /** App client. Keys are written without the prefix: `session:{sid}`. */
  readonly client: Redis;

  constructor() {
    this.client = new Redis(env.REDIS_URL, {
      keyPrefix: REDIS_KEY_PREFIX,
      ...REDIS_CLIENT_OPTIONS,
    });
  }

  async ping(): Promise<boolean> {
    return (await this.client.ping()) === 'PONG';
  }

  async onModuleDestroy(): Promise<void> {
    // QUIT can't be sent while Redis is down; just drop the connection then.
    await this.client.quit().catch(() => this.client.disconnect());
  }
}

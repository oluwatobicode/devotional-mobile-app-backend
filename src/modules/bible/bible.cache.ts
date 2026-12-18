import { Injectable, Logger } from '@nestjs/common';
import { withTimeout } from '../../common/utils/timeout';
import { RedisService } from '../../redis/redis.service';

// redis cache for youversion answers; any redis error is a miss

const REDIS_TIMEOUT_MS = 500;

export interface Cached<T> {
  value: T;
  // Seconds this entry has left
  ttlSeconds: number;
}

interface Entry<T> {
  value: T;
  expiresAt: number;
}

@Injectable()
export class BibleCache {
  private readonly logger = new Logger(BibleCache.name);

  constructor(private readonly redis: RedisService) {}

  async get<T>(key: string, now = Date.now()): Promise<Cached<T> | null> {
    let raw: string | null;
    try {
      raw = await withTimeout(this.redis.client.get(key), REDIS_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`Redis read failed: ${describe(err)}`);
      return null;
    }
    if (raw === null) return null;
    try {
      const entry = JSON.parse(raw) as Entry<T>;
      const ttlSeconds = Math.floor((entry.expiresAt - now) / 1000);
      if (!(ttlSeconds > 0) || entry.value === undefined) return null;
      return { value: entry.value, ttlSeconds };
    } catch {
      return null;
    }
  }

  // Keeps `value` for `ttlSeconds`; 0 or less stores nothing.
  async set<T>(
    key: string,
    value: T,
    ttlSeconds: number,
    now = Date.now(),
  ): Promise<void> {
    const seconds = Math.floor(ttlSeconds);
    if (!(seconds > 0)) return;
    const entry: Entry<T> = { value, expiresAt: now + seconds * 1000 };
    try {
      await withTimeout(
        this.redis.client.set(key, JSON.stringify(entry), 'EX', seconds),
        REDIS_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.warn(`Redis write failed: ${describe(err)}`);
    }
  }

  // Cached value, else `load()` stored for min(its ttl, maxSeconds); errors never stored.
  async through<T>(
    key: string,
    maxSeconds: number,
    load: () => Promise<{ data: T; ttlSeconds: number }>,
  ): Promise<Cached<T>> {
    const hit = await this.get<T>(key);
    if (hit) return hit;
    const fresh = await load();
    const ttlSeconds = Math.max(0, Math.min(fresh.ttlSeconds, maxSeconds));
    await this.set(key, fresh.data, ttlSeconds);
    return { value: fresh.data, ttlSeconds };
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

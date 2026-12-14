import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { withTimeout } from '../utils/timeout';

type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/** A storage call slower than this counts as failed. */
export const THROTTLER_STORAGE_TIMEOUT_MS = 1_000;
/** At most one "rate limiting is off" warning per this long. */
export const FAIL_OPEN_WARN_INTERVAL_MS = 60_000;

/**
 * Wraps the Redis throttler storage so a Redis outage never takes the API
 * down: if counting fails or times out, the request is let through (as if it
 * were the first hit) and a warning is logged at most once a minute.
 */
export class FailOpenThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(FailOpenThrottlerStorage.name);
  private lastWarnAt = -Infinity;

  constructor(
    private readonly inner: ThrottlerStorage,
    private readonly timeoutMs = THROTTLER_STORAGE_TIMEOUT_MS,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    try {
      return await withTimeout(
        this.inner.increment(key, ttl, limit, blockDuration, throttlerName),
        this.timeoutMs,
      );
    } catch (err) {
      this.warn(err);
      return {
        totalHits: 0,
        timeToExpire: Math.ceil(ttl / 1000),
        isBlocked: false,
        timeToBlockExpire: 0,
      };
    }
  }

  private warn(err: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < FAIL_OPEN_WARN_INTERVAL_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(
      `Rate limiting is off: the counter store failed (${
        err instanceof Error ? err.message : String(err)
      }). Requests are let through until it is back.`,
    );
  }
}

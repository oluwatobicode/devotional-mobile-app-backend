import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisService } from '../../redis/redis.service';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';

/** Default: 120 requests a minute. Tighter limits go on routes with @Throttle(). */
export const DEFAULT_RATE_LIMIT = { ttl: 60_000, limit: 120 };

/**
 * Rate limiting with counts in Redis, so limits hold across API instances.
 * Signed-in requests are counted per user, others per IP (UserThrottlerGuard).
 * The guard itself is registered in AppModule, after SessionGuard.
 * Fails open: if Redis can't be reached, requests go through unthrottled
 * (see FailOpenThrottlerStorage) rather than failing with 500.
 */
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ name: 'default', ...DEFAULT_RATE_LIMIT }],
        storage: new FailOpenThrottlerStorage(
          new ThrottlerStorageRedisService(redis.client),
        ),
      }),
    }),
  ],
})
export class ThrottleModule {}

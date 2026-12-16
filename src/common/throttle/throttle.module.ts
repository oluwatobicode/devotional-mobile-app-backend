import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisService } from '../../redis/redis.service';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';

// Default: 120 requests a minute. Tighter limits go on routes with @Throttle().
export const DEFAULT_RATE_LIMIT = { ttl: 60_000, limit: 120 };

// rate limits counted in redis, per user or per ip; fails open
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

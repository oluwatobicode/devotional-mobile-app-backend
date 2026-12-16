import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { env } from '../config/env.validation';

// BullMQ keys live under `lamba:bull:*`.
export const QUEUE_PREFIX = 'lamba:bull';

// shared bullmq connection for api and worker
@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      useFactory: () => ({
        // Own connection: BullMQ refuses keyPrefix and needs maxRetriesPerRequest: null.
        connection: { url: env.REDIS_URL, maxRetriesPerRequest: null },
        prefix: QUEUE_PREFIX,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
          removeOnFail: { age: 30 * 24 * 3600 },
        },
      }),
    }),
  ],
  exports: [BullModule],
})
export class QueueModule {}

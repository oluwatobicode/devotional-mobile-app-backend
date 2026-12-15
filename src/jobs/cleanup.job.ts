import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import {
  CLEANUP_JOB,
  CLEANUP_QUEUE,
  CLEANUP_SCHEDULE,
  CLEANUP_SCHEDULER_ID,
} from './cleanup.queue';
import { CleanupService, type CleanupResult } from './cleanup.service';
import { ReportedWorkerHost } from './reported-worker-host';

/**
 * Worker side of the daily cleanup (tombstones stored over 90 days ago, expired
 * email tokens, push outbox rows settled and invite codes expired over 30 days ago). One job scheduler with a fixed id, so however many workers
 * start, each day gets one job, taken by one worker; CleanupService's Redis
 * lock stops a second run overlapping a slow one. Only imported by
 * WorkerModule. Failures reach Sentry through ReportedWorkerHost.
 */
@Processor(CLEANUP_QUEUE, { concurrency: 1 })
export class CleanupProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(CleanupProcessor.name);

  constructor(
    @InjectQueue(CLEANUP_QUEUE) private readonly queue: Queue,
    private readonly cleanup: CleanupService,
  ) {
    super();
  }

  async process(job: Job): Promise<CleanupResult> {
    this.logger.log(`Cleanup started (${job.name})`);
    return this.cleanup.run();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        CLEANUP_SCHEDULER_ID,
        { ...CLEANUP_SCHEDULE },
        { name: CLEANUP_JOB.DAILY },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the cleanup: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: CLEANUP_QUEUE })],
  providers: [CleanupService, CleanupProcessor],
})
export class CleanupJobModule {}

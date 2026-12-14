import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { SermonSyncModule } from '../modules/sermons/sermon-sync.module';
import {
  SermonSyncService,
  type SyncResult,
} from '../modules/sermons/sermon-sync.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReportedWorkerHost } from './reported-worker-host';
import {
  SERMON_SYNC_JOB,
  SERMON_SYNC_QUEUE,
  SERMON_SYNC_SCHEDULE,
  SERMON_SYNC_SCHEDULER_ID,
} from './sermon-sync.queue';

/**
 * Worker side of the sermon sync: runs the job, keeps the weekly schedule,
 * and runs once at start when there are no sermons yet. Only imported by
 * WorkerModule, so the API never processes jobs. Failures reach Sentry
 * through ReportedWorkerHost.
 */
@Processor(SERMON_SYNC_QUEUE, { concurrency: 1 })
export class SermonSyncProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(SermonSyncProcessor.name);

  constructor(
    @InjectQueue(SERMON_SYNC_QUEUE) private readonly queue: Queue,
    private readonly sync: SermonSyncService,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  /** Missing YouTube settings make `run()` log and return `skipped`, never throw. */
  async process(job: Job): Promise<SyncResult> {
    this.logger.log(`Sermon sync started (${job.name})`);
    return this.sync.run();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        SERMON_SYNC_SCHEDULER_ID,
        { ...SERMON_SYNC_SCHEDULE },
        { name: SERMON_SYNC_JOB.WEEKLY },
      );

      if ((await this.prisma.sermon.count()) === 0) {
        // Fixed job id: several workers starting together add it once.
        await this.queue.add(
          SERMON_SYNC_JOB.INITIAL,
          {},
          {
            jobId: 'sermon-sync-initial',
            removeOnComplete: true,
            removeOnFail: true,
          },
        );
        this.logger.log('No sermons yet: queued a first sync');
      }
    } catch (err) {
      this.logger.error(
        `Could not schedule the sermon sync: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [
    BullModule.registerQueue({ name: SERMON_SYNC_QUEUE }),
    SermonSyncModule,
  ],
  providers: [SermonSyncProcessor],
})
export class SermonSyncJobModule {}

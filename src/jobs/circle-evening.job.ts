import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { CircleEveningModule } from '../modules/circles/evening/circle-evening.module';
import {
  CircleEveningService,
  type EveningResult,
} from '../modules/circles/evening/circle-evening.service';
import {
  CIRCLE_EVENING_JOB,
  CIRCLE_EVENING_JOB_OPTIONS,
  CIRCLE_EVENING_QUEUE,
  CIRCLE_EVENING_SCHEDULE,
  CIRCLE_EVENING_SCHEDULER_ID,
} from './circle-evening.queue';
import { ReportedWorkerHost } from './reported-worker-host';

/**
 * Worker side of the circle evening summary (block 4.9): one job scheduler with a fixed id,
 * so however many workers start there is one job an hour. A second run in the same hour (a
 * retry, an overlap) sends nothing twice: CircleEveningService claims each member, circle and
 * day in Redis first. Only imported by WorkerModule. Failures reach Sentry through
 * ReportedWorkerHost.
 */
@Processor(CIRCLE_EVENING_QUEUE, { concurrency: 1 })
export class CircleEveningProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(CircleEveningProcessor.name);

  constructor(
    @InjectQueue(CIRCLE_EVENING_QUEUE) private readonly queue: Queue,
    private readonly evening: CircleEveningService,
  ) {
    super();
  }

  process(): Promise<EveningResult> {
    return this.evening.run();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        CIRCLE_EVENING_SCHEDULER_ID,
        { ...CIRCLE_EVENING_SCHEDULE },
        { name: CIRCLE_EVENING_JOB.HOURLY, opts: CIRCLE_EVENING_JOB_OPTIONS },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the circle evening job: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [
    BullModule.registerQueue({ name: CIRCLE_EVENING_QUEUE }),
    CircleEveningModule,
  ],
  providers: [CircleEveningProcessor],
})
export class CircleEveningJobModule {}

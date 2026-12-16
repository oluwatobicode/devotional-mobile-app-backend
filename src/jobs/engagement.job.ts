import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { EngagementModule } from '../modules/engagement/engagement.module';
import {
  EngagementService,
  type EngagementResult,
} from '../modules/engagement/engagement.service';
import {
  ENGAGEMENT_JOB,
  ENGAGEMENT_JOB_OPTIONS,
  ENGAGEMENT_QUEUE,
  ENGAGEMENT_SCHEDULE,
  ENGAGEMENT_SCHEDULER_ID,
} from './engagement.queue';
import { ReportedWorkerHost } from './reported-worker-host';

// daily engagement worker; reruns give the same rows
@Processor(ENGAGEMENT_QUEUE, { concurrency: 1 })
export class EngagementProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(EngagementProcessor.name);

  constructor(
    @InjectQueue(ENGAGEMENT_QUEUE) private readonly queue: Queue,
    private readonly engagement: EngagementService,
  ) {
    super();
  }

  process(job: Job): Promise<EngagementResult> {
    this.logger.log(`Engagement started (${job.name})`);
    return this.engagement.run();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        ENGAGEMENT_SCHEDULER_ID,
        { ...ENGAGEMENT_SCHEDULE },
        { name: ENGAGEMENT_JOB.DAILY, opts: ENGAGEMENT_JOB_OPTIONS },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the engagement job: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [
    BullModule.registerQueue({ name: ENGAGEMENT_QUEUE }),
    EngagementModule,
  ],
  providers: [EngagementProcessor],
})
export class EngagementJobModule {}

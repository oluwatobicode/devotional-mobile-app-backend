import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { CampaignSenderModule } from '../modules/campaigns/campaign-sender.module';
import {
  CampaignSenderService,
  type CampaignTickResult,
} from '../modules/campaigns/campaign-sender.service';
import {
  CAMPAIGN_JOB,
  CAMPAIGN_QUEUE,
  CAMPAIGN_SCHEDULER_ID,
  CAMPAIGN_TICK_EVERY_MS,
  CAMPAIGN_TICK_OPTIONS,
} from './campaign-sender.queue';
import { ReportedWorkerHost } from './reported-worker-host';

/**
 * Worker side of staff campaigns (block 5.6): a `tick` every 10 s under a fixed scheduler id,
 * plus the `run-now` job "send now" adds. Every job does the same thing
 * (`CampaignSenderService.tick`); overlapping ticks (two workers) are safe, see the service.
 * Only imported by WorkerModule. Failures reach Sentry through ReportedWorkerHost.
 */
@Processor(CAMPAIGN_QUEUE, { concurrency: 1 })
export class CampaignSenderProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(CampaignSenderProcessor.name);

  constructor(
    @InjectQueue(CAMPAIGN_QUEUE) private readonly queue: Queue,
    private readonly sender: CampaignSenderService,
  ) {
    super();
  }

  process(): Promise<CampaignTickResult> {
    return this.sender.tick();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        CAMPAIGN_SCHEDULER_ID,
        { every: CAMPAIGN_TICK_EVERY_MS },
        { name: CAMPAIGN_JOB.TICK, opts: CAMPAIGN_TICK_OPTIONS },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the campaign sender: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [
    BullModule.registerQueue({ name: CAMPAIGN_QUEUE }),
    CampaignSenderModule,
  ],
  providers: [CampaignSenderProcessor],
})
export class CampaignSenderJobModule {}

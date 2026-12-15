import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { PushSenderModule } from '../modules/notifications/push-sender.module';
import {
  type ReceiptResult,
  type SendResult,
  PushSenderService,
} from '../modules/notifications/push-sender.service';
import {
  PUSH_JOB,
  PUSH_QUEUE,
  PUSH_RECEIPTS_EVERY_MS,
  PUSH_RECEIPTS_SCHEDULER_ID,
  PUSH_SEND_EVERY_MS,
  PUSH_SEND_SCHEDULER_ID,
  PUSH_TICK_OPTIONS,
} from './push.queue';
import { ReportedWorkerHost } from './reported-worker-host';

/**
 * Worker side of push (block 4.3): `send` every 5 s, `receipts` every 5 minutes (see
 * push.queue.ts for why it polls). Each scheduler has a fixed id, so however many workers
 * start there is one tick per interval; and if two ticks do overlap (a slow one, or two
 * workers), PushSenderService's `FOR UPDATE SKIP LOCKED` claim means no row is sent twice.
 * Only imported by WorkerModule. Failures reach Sentry through ReportedWorkerHost.
 */
@Processor(PUSH_QUEUE, { concurrency: 1 })
export class PushProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(PushProcessor.name);

  constructor(
    @InjectQueue(PUSH_QUEUE) private readonly queue: Queue,
    private readonly sender: PushSenderService,
  ) {
    super();
  }

  async process(job: Job): Promise<SendResult | ReceiptResult> {
    if (job.name === PUSH_JOB.RECEIPTS) return this.sender.checkReceipts();
    return this.sender.sendDue();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        PUSH_SEND_SCHEDULER_ID,
        { every: PUSH_SEND_EVERY_MS },
        { name: PUSH_JOB.SEND, opts: PUSH_TICK_OPTIONS },
      );
      await this.queue.upsertJobScheduler(
        PUSH_RECEIPTS_SCHEDULER_ID,
        { every: PUSH_RECEIPTS_EVERY_MS },
        { name: PUSH_JOB.RECEIPTS, opts: PUSH_TICK_OPTIONS },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the push sender: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: PUSH_QUEUE }), PushSenderModule],
  providers: [PushProcessor],
})
export class PushJobModule {}

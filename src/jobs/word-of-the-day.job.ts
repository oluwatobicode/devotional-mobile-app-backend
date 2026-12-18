import { BullModule, InjectQueue, Processor } from '@nestjs/bullmq';
import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  WordMorningService,
  type WordMorningResult,
} from '../modules/word-of-the-day/word-morning.service';
import { WordMorningModule } from '../modules/word-of-the-day/word-of-the-day.module';
import {
  WORD_OF_THE_DAY_JOB,
  WORD_OF_THE_DAY_JOB_OPTIONS,
  WORD_OF_THE_DAY_QUEUE,
  WORD_OF_THE_DAY_SCHEDULE,
  WORD_OF_THE_DAY_SCHEDULER_ID,
} from './word-of-the-day.queue';
import { ReportedWorkerHost } from './reported-worker-host';

// word of the day worker: hourly; saved rows and push claims make retries safe
@Processor(WORD_OF_THE_DAY_QUEUE, { concurrency: 1 })
export class WordOfTheDayProcessor
  extends ReportedWorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(WordOfTheDayProcessor.name);

  constructor(
    @InjectQueue(WORD_OF_THE_DAY_QUEUE) private readonly queue: Queue,
    private readonly morning: WordMorningService,
  ) {
    super();
  }

  process(): Promise<WordMorningResult> {
    return this.morning.run();
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        WORD_OF_THE_DAY_SCHEDULER_ID,
        { ...WORD_OF_THE_DAY_SCHEDULE },
        { name: WORD_OF_THE_DAY_JOB.HOURLY, opts: WORD_OF_THE_DAY_JOB_OPTIONS },
      );
    } catch (err) {
      this.logger.error(
        `Could not schedule the word of the day job: ${(err as Error).message}`,
      );
    }
  }
}

@Module({
  imports: [
    BullModule.registerQueue({ name: WORD_OF_THE_DAY_QUEUE }),
    WordMorningModule,
  ],
  providers: [WordOfTheDayProcessor],
})
export class WordOfTheDayJobModule {}

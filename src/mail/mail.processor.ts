import { Processor } from '@nestjs/bullmq';
import { Logger, Module } from '@nestjs/common';
import type { Job } from 'bullmq';
import { ReportedWorkerHost } from '../jobs/reported-worker-host';
import { MailModule } from './mail.module';
import { MAIL_QUEUE, type MailJobData } from './mail.queue';
import { MailService } from './mail.service';

/**
 * Worker side of the `mail` queue: sends each queued email. Only imported
 * by WorkerModule. Failures retry (MAIL_JOB_OPTIONS) and reach Sentry
 * through ReportedWorkerHost, without the job's data. Job data is never
 * logged: it can hold a token.
 */
@Processor(MAIL_QUEUE, { concurrency: 5 })
export class MailProcessor extends ReportedWorkerHost {
  private readonly logger = new Logger(MailProcessor.name);

  constructor(private readonly mail: MailService) {
    super();
  }

  async process(job: Job<MailJobData>): Promise<void> {
    // Same key on every attempt, so Resend drops a duplicate after a timeout.
    await this.mail.deliver(job.data, { idempotencyKey: `mail-${job.id}` });
    this.logger.log(`Sent ${job.name} email (job ${job.id})`);
  }
}

@Module({
  imports: [MailModule],
  providers: [MailProcessor],
})
export class MailWorkerModule {}

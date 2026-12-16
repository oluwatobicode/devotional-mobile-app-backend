import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { Job } from 'bullmq';

// base for bullmq processors: failures to sentry, never the job data
export abstract class ReportedWorkerHost extends WorkerHost {
  private readonly failureLogger = new Logger(ReportedWorkerHost.name);

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    reportJobFailure(job, error, this.failureLogger);
  }
}

// Logs a failed job and reports it to Sentry, without its data.
export function reportJobFailure(
  job: Pick<Job, 'name' | 'id' | 'queueName' | 'attemptsMade'> | undefined,
  error: Error,
  logger: Pick<Logger, 'error'> = new Logger(ReportedWorkerHost.name),
): void {
  const name = job?.name ?? 'unknown';
  const id = job?.id ?? 'unknown';
  logger.error(
    `Job ${job?.queueName ?? '?'}/${name} (${id}) failed: ${error.message}`,
  );
  Sentry.captureException(error, {
    tags: {
      queue: job?.queueName ?? 'unknown',
      'job.name': name,
      'job.id': id,
      'job.attempt': String(job?.attemptsMade ?? 0),
    },
  });
}

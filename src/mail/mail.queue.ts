import type { JobsOptions } from 'bullmq';
import type { MailTemplate, MailTemplateData } from './templates';

/**
 * The `mail` queue. The API adds jobs (MailService.send); only the worker
 * sends them (MailProcessor in mail.processor.ts).
 */
export const MAIL_QUEUE = 'mail';

/** A mail job: the template, the recipient and only that template's fields. */
export type MailJobData = {
  [K in MailTemplate]: { template: K; to: string; data: MailTemplateData[K] };
}[MailTemplate];

/**
 * Same retries as every queue (5 attempts, exponential from 10 s: about
 * 2.5 minutes in all), but jobs here can hold a verify or reset token:
 * - completed jobs are deleted at once (nothing to keep once sent);
 * - failed jobs are kept 24 hours (the longest a token lives) and at most
 *   1,000, long enough to look into a Resend outage, then they go.
 */
export const MAIL_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600, count: 1000 },
};

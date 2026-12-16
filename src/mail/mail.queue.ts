import type { JobsOptions } from 'bullmq';
import type { MailTemplate, MailTemplateData } from './templates';

// mail queue: api adds, worker sends
export const MAIL_QUEUE = 'mail';

// A mail job: the template, the recipient and only that template's fields.
export type MailJobData = {
  [K in MailTemplate]: { template: K; to: string; data: MailTemplateData[K] };
}[MailTemplate];

// jobs can hold tokens: drop on success, keep failures 24h max
export const MAIL_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600, count: 1000 },
};

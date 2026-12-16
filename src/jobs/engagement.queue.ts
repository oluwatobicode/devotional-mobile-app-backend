// engagement queue, processed only by the worker
export const ENGAGEMENT_QUEUE = 'engagement';

// Fixed id: upserting it on every worker start never adds a second schedule.
export const ENGAGEMENT_SCHEDULER_ID = 'engagement-daily';

// daily at 03:00 lagos, before the 03:30 cleanup
export const ENGAGEMENT_SCHEDULE = {
  pattern: '0 3 * * *',
  tz: 'Africa/Lagos',
} as const;

// Job names. Both do the same work.
export const ENGAGEMENT_JOB = {
  DAILY: 'daily',
  RUN_NOW: 'run-now',
} as const;

// retry from the start, 3 times, 5 minutes apart
export const ENGAGEMENT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'fixed', delay: 5 * 60_000 },
  removeOnComplete: { count: 30 },
  removeOnFail: { count: 100 },
} as const;

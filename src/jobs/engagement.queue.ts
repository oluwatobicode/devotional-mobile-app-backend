/**
 * The `engagement` queue (docs/backend.md §14, §19, block 5.1). Processed only by the worker
 * (src/jobs/engagement.job.ts). The API can add a `run-now` job to it (admin, later).
 */
export const ENGAGEMENT_QUEUE = 'engagement';

/** Fixed id: upserting it on every worker start never adds a second schedule. */
export const ENGAGEMENT_SCHEDULER_ID = 'engagement-daily';

/**
 * Every day at 03:00 Lagos time (WAT, UTC+1 all year: 02:00 UTC). Before the 03:30 cleanup, so
 * the two don't overlap on a normal day.
 */
export const ENGAGEMENT_SCHEDULE = {
  pattern: '0 3 * * *',
  tz: 'Africa/Lagos',
} as const;

/** Job names. Both do the same work. */
export const ENGAGEMENT_JOB = {
  DAILY: 'daily',
  RUN_NOW: 'run-now',
} as const;

/**
 * A failed run is retried from the start (every row is rewritten, so a retry is harmless).
 * Three tries, 5 minutes apart.
 */
export const ENGAGEMENT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'fixed', delay: 5 * 60_000 },
  removeOnComplete: { count: 30 },
  removeOnFail: { count: 100 },
} as const;

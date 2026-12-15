/**
 * The `circle-evening` queue (docs/backend.md §14, block 4.9). Processed only by the worker
 * (src/jobs/circle-evening.job.ts).
 */
export const CIRCLE_EVENING_QUEUE = 'circle-evening';

/** Fixed id: upserting it on every worker start never adds a second schedule. */
export const CIRCLE_EVENING_SCHEDULER_ID = 'circle-evening-hourly';

/**
 * Every hour at minute 1 (UTC): each time zone is in its 23:00 hour for exactly one run a day,
 * half- and quarter-hour zones included (23:31 in India, 23:46 in Nepal). Minute 1, not 0, so
 * a worker clock a moment behind never reads 22:59.
 */
export const CIRCLE_EVENING_SCHEDULE = {
  pattern: '1 * * * *',
  tz: 'UTC',
} as const;

/** Job names. */
export const CIRCLE_EVENING_JOB = {
  HOURLY: 'hourly',
} as const;

/**
 * A failed run is retried (a circle's transaction failed; members already queued are skipped
 * by their Redis claim). Three tries a minute apart, well inside the hour.
 */
export const CIRCLE_EVENING_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'fixed', delay: 60_000 },
  removeOnComplete: { count: 48 },
  removeOnFail: { count: 200 },
} as const;

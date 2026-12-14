/**
 * The `cleanup` queue (docs/backend.md §3, §14: tombstone-cleanup and
 * email-token-cleanup). Processed only by the worker (src/jobs/cleanup.job.ts).
 */
export const CLEANUP_QUEUE = 'cleanup';

/** Fixed id: upserting it on every worker start never creates a second schedule. */
export const CLEANUP_SCHEDULER_ID = 'cleanup-daily';

/**
 * Every day at 03:30 Lagos time: the quietest hour (nobody's morning prayer
 * yet, well after evening use), and clear of the Monday 06:00 sermon sync.
 */
export const CLEANUP_SCHEDULE = {
  pattern: '30 3 * * *',
  tz: 'Africa/Lagos',
} as const;

/** Job names. */
export const CLEANUP_JOB = {
  DAILY: 'daily',
} as const;

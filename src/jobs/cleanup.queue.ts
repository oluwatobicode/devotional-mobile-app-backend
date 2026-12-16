// cleanup queue, processed only by the worker
export const CLEANUP_QUEUE = 'cleanup';

// Fixed id: upserting it on every worker start never creates a second schedule.
export const CLEANUP_SCHEDULER_ID = 'cleanup-daily';

// daily at 03:30 lagos, clear of the monday sermon sync
export const CLEANUP_SCHEDULE = {
  pattern: '30 3 * * *',
  tz: 'Africa/Lagos',
} as const;

// Job names.
export const CLEANUP_JOB = {
  DAILY: 'daily',
} as const;

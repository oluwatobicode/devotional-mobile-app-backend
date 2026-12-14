/**
 * The `sermon-sync` queue (docs/backend.md §10, §14). Registered by the API
 * (so the admin panel can add a "run now" job) and processed only by the
 * worker (src/jobs/sermon-sync.job.ts).
 */
export const SERMON_SYNC_QUEUE = 'sermon-sync';

/** Fixed id: upserting it on every worker start never creates a second schedule. */
export const SERMON_SYNC_SCHEDULER_ID = 'sermon-sync-weekly';

/** Mondays 06:00 Lagos time. CCI posts sermons weekly; staff use "run now" for sooner. */
export const SERMON_SYNC_SCHEDULE = {
  pattern: '0 6 * * 1',
  tz: 'Africa/Lagos',
} as const;

/** Job names. */
export const SERMON_SYNC_JOB = {
  WEEKLY: 'weekly',
  /** Added at worker start when there are no sermons yet. */
  INITIAL: 'initial',
  /** Added by the admin panel (block 5.3). */
  RUN_NOW: 'run-now',
} as const;

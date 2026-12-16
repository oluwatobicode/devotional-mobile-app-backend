// circle-evening queue, processed only by the worker
export const CIRCLE_EVENING_QUEUE = 'circle-evening';

// Fixed id: upserting it on every worker start never adds a second schedule.
export const CIRCLE_EVENING_SCHEDULER_ID = 'circle-evening-hourly';

// hourly at minute 1 utc so every zone gets its 23:00 hour once
export const CIRCLE_EVENING_SCHEDULE = {
  pattern: '1 * * * *',
  tz: 'UTC',
} as const;

// Job names.
export const CIRCLE_EVENING_JOB = {
  HOURLY: 'hourly',
} as const;

// retry 3 times a minute apart; queued members are skipped by their claim
export const CIRCLE_EVENING_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'fixed', delay: 60_000 },
  removeOnComplete: { count: 48 },
  removeOnFail: { count: 200 },
} as const;

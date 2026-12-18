// word-of-the-day queue, processed only by the worker
export const WORD_OF_THE_DAY_QUEUE = 'word-of-the-day';

// fixed id: upserting it on every worker start never adds a second schedule
export const WORD_OF_THE_DAY_SCHEDULER_ID = 'word-of-the-day-hourly';

// hourly at minute 1 utc so every zone gets its 02:00 hour once
export const WORD_OF_THE_DAY_SCHEDULE = {
  pattern: '1 * * * *',
  tz: 'UTC',
} as const;

export const WORD_OF_THE_DAY_JOB = {
  HOURLY: 'hourly',
} as const;

// retry 3 times a minute apart; saved words and claimed pushes are skipped
export const WORD_OF_THE_DAY_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'fixed', delay: 60_000 },
  removeOnComplete: { count: 48 },
  removeOnFail: { count: 200 },
} as const;

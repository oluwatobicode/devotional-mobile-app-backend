// campaign-sender queue; polls, state lives in postgres
export const CAMPAIGN_QUEUE = 'campaign-sender';

export const CAMPAIGN_JOB = {
  // Starts due campaigns and sends the next recipients.
  TICK: 'tick',
  // The same, added by "send now".
  RUN_NOW: 'run-now',
} as const;

// Fixed ids: one schedule however many workers start; one run-now at a time.
export const CAMPAIGN_SCHEDULER_ID = 'campaign-sender-tick';
export const CAMPAIGN_RUN_NOW_JOB_ID = 'campaign-sender-run-now';

export const CAMPAIGN_TICK_EVERY_MS = 10_000;

// A failed tick isn't retried (the next is 10 s away); finished ticks are dropped quickly.
export const CAMPAIGN_TICK_OPTIONS = {
  attempts: 1,
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 200 },
} as const;

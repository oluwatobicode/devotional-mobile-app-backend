/**
 * The `push` queue (docs/backend.md §9 and §14: push-sender). Processed only by the worker
 * (src/jobs/push.job.ts).
 *
 * **Polling, not wake-ups.** `notify` runs inside the caller's transaction, so it can't
 * enqueue a job safely: the job could run before the transaction commits (and find nothing),
 * or the transaction could roll back after the job was queued. Every caller would have to
 * enqueue after its commit, and a forgotten one would leave a push waiting. Instead a job
 * scheduler runs `send` every 5 seconds: one indexed query when nothing is due, pushes reach
 * phones within ~5 s, and batch windows and retry backoffs (`sendAfter` in the future) need
 * no delayed jobs. A crash loses nothing: the rows stay in Postgres.
 */
export const PUSH_QUEUE = 'push';

export const PUSH_JOB = {
  /** Sends due outbox rows. */
  SEND: 'send',
  /** Reads Expo receipts and removes DeviceNotRegistered tokens. */
  RECEIPTS: 'receipts',
} as const;

/** Fixed ids: upserting them on every worker start never adds a second schedule. */
export const PUSH_SEND_SCHEDULER_ID = 'push-send';
export const PUSH_RECEIPTS_SCHEDULER_ID = 'push-receipts';

export const PUSH_SEND_EVERY_MS = 5_000;
export const PUSH_RECEIPTS_EVERY_MS = 5 * 60_000;

/**
 * A tick that fails isn't retried (the next one is seconds away; per-row retries live in the
 * outbox), and finished ticks are dropped quickly: one every 5 s would fill Redis otherwise.
 */
export const PUSH_TICK_OPTIONS = {
  attempts: 1,
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 200 },
} as const;

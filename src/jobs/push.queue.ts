// push queue polls because notify runs inside the caller's tx
export const PUSH_QUEUE = 'push';

export const PUSH_JOB = {
  // Sends due outbox rows.
  SEND: 'send',
  // Reads Expo receipts and removes DeviceNotRegistered tokens.
  RECEIPTS: 'receipts',
} as const;

// Fixed ids: upserting them on every worker start never adds a second schedule.
export const PUSH_SEND_SCHEDULER_ID = 'push-send';
export const PUSH_RECEIPTS_SCHEDULER_ID = 'push-receipts';

export const PUSH_SEND_EVERY_MS = 5_000;
export const PUSH_RECEIPTS_EVERY_MS = 5 * 60_000;

// ticks aren't retried and are dropped quickly
export const PUSH_TICK_OPTIONS = {
  attempts: 1,
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 200 },
} as const;

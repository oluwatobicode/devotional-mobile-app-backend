import type { JobsOptions } from 'bullmq';
import type { DetachedSealed } from '../../common/crypto/crypto.service';

// retries apple revokes that failed during account deletion
export const APPLE_REVOKE_QUEUE = 'apple-revoke';
export const APPLE_REVOKE_JOB = 'revoke';

// Encryption context for the sealed token in a job.
export const APPLE_REVOKE_JOB_CONTEXT = 'job.appleRevoke';

// token sealed with its own key: redis never holds it in plain text
export interface AppleRevokeJobData {
  // The deleted user, for logs only.
  userId: string;
  token: DetachedSealed;
}

// 8 attempts from 1 min (~4 h); done deleted at once, failed after a day
export const APPLE_REVOKE_JOB_OPTIONS: JobsOptions = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600, count: 1000 },
};

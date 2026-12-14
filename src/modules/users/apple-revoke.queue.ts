import type { JobsOptions } from 'bullmq';
import type { DetachedSealed } from '../../common/crypto/crypto.service';

/**
 * The `apple-revoke` queue: Sign in with Apple revokes that failed during
 * account deletion (Apple down or slow). The deletion goes ahead; the worker
 * retries the revoke (AppleRevokeProcessor).
 */
export const APPLE_REVOKE_QUEUE = 'apple-revoke';
export const APPLE_REVOKE_JOB = 'revoke';

/** Encryption context for the sealed token in a job. */
export const APPLE_REVOKE_JOB_CONTEXT = 'job.appleRevoke';

/**
 * The user's data key is gone by the time the job runs, so the token is
 * sealed with its own key wrapped by the master key (CryptoService.sealDetached):
 * Redis never holds it in plain text.
 */
export interface AppleRevokeJobData {
  /** The deleted user, for logs only. */
  userId: string;
  token: DetachedSealed;
}

/**
 * 8 attempts, exponential from 1 minute (about 4 hours in all). Done jobs
 * are deleted at once; failed ones after a day. Either way the token goes.
 */
export const APPLE_REVOKE_JOB_OPTIONS: JobsOptions = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600, count: 1000 },
};

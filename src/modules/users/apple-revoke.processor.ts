import { BullModule, Processor } from '@nestjs/bullmq';
import { Logger, Module } from '@nestjs/common';
import { UnrecoverableError, type Job } from 'bullmq';
import { CryptoModule } from '../../common/crypto/crypto.module';
import { CryptoService } from '../../common/crypto/crypto.service';
import { ReportedWorkerHost } from '../../jobs/reported-worker-host';
import { AppleApiError, AppleAuthService } from '../auth/apple-auth.service';
import {
  APPLE_REVOKE_JOB_CONTEXT,
  APPLE_REVOKE_QUEUE,
  type AppleRevokeJobData,
} from './apple-revoke.queue';

/** Apple's answers that mean the token can never be revoked by retrying. */
const PERMANENT_APPLE_ERRORS = new Set(['invalid_grant', 'invalid_client']);

/**
 * Worker side of the `apple-revoke` queue: opens the sealed Apple refresh
 * token in memory and revokes it. Apple 5xx and network failures retry
 * (APPLE_REVOKE_JOB_OPTIONS); a seal that can't be opened, or Apple saying
 * `invalid_grant` / `invalid_client` (400), fails at once with BullMQ's
 * UnrecoverableError, since retrying can't change the answer. Failures
 * reach Sentry through ReportedWorkerHost, without the job's data. The
 * token is never logged.
 */
@Processor(APPLE_REVOKE_QUEUE, { concurrency: 2 })
export class AppleRevokeProcessor extends ReportedWorkerHost {
  private readonly logger = new Logger(AppleRevokeProcessor.name);

  constructor(
    private readonly apple: AppleAuthService,
    private readonly crypto: CryptoService,
  ) {
    super();
  }

  async process(job: Job<AppleRevokeJobData>): Promise<void> {
    let token: string;
    try {
      token = this.crypto.openDetached(
        job.data.token,
        APPLE_REVOKE_JOB_CONTEXT,
      );
    } catch (err) {
      // Only the error's class name: never anything from the job's data.
      const reason = err instanceof Error ? err.name : 'unknown error';
      throw this.giveUp(
        job,
        `the sealed token could not be opened (${reason})`,
      );
    }
    try {
      await this.apple.revokeRefreshToken(token);
    } catch (err) {
      if (
        err instanceof AppleApiError &&
        err.status === 400 &&
        err.code &&
        PERMANENT_APPLE_ERRORS.has(err.code)
      ) {
        // AppleApiError messages hold only the path, status and Apple's code.
        throw this.giveUp(job, err.message);
      }
      throw err;
    }
    this.logger.log(
      `Revoked Sign in with Apple for deleted user ${job.data.userId} (job ${job.id})`,
    );
  }

  private giveUp(job: Job<AppleRevokeJobData>, reason: string): Error {
    this.logger.warn(
      `Giving up revoking Sign in with Apple for deleted user ${job.data.userId} (job ${job.id}): ${reason}`,
    );
    return new UnrecoverableError(`Apple revoke can't succeed: ${reason}`);
  }
}

/** Only imported by WorkerModule. */
@Module({
  imports: [
    CryptoModule,
    BullModule.registerQueue({ name: APPLE_REVOKE_QUEUE }),
  ],
  providers: [AppleAuthService, AppleRevokeProcessor],
})
export class AppleRevokeWorkerModule {}

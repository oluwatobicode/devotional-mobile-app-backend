import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ERROR } from '../../common/constants/messages.config';
import { CryptoService } from '../../common/crypto/crypto.service';
import { AppException } from '../../common/errors/app.exception';
import { withTimeout } from '../../common/utils/timeout';
import {
  AuthProvider,
  ReportTarget,
  type Prisma,
} from '../../generated/prisma/client';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { handOverCirclesOf } from '../circles/circle-membership';
import { lockReportTarget } from '../reports/report-rules';
import { stripUserFromAuditMeta } from '../admin/audit/audit-meta';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  AppleAuthService,
} from '../auth/apple-auth.service';
import { MAIL_QUEUE_TIMEOUT_MS } from '../auth/auth.constants';
import { redisOr503 } from '../auth/auth.service';
import { SessionService } from '../auth/session.service';
import {
  APPLE_REVOKE_JOB,
  APPLE_REVOKE_JOB_CONTEXT,
  APPLE_REVOKE_JOB_OPTIONS,
  APPLE_REVOKE_QUEUE,
  type AppleRevokeJobData,
} from './apple-revoke.queue';
import { AccountConfirmService } from './account-confirm.service';
import { ChangePasswordLockoutService } from './change-password-lockout.service';
import type { DeleteAccountInput } from './dto/delete-account.dto';

interface Identity {
  provider: AuthProvider;
  providerUserId: string;
  appleRefreshTokenEnc: Uint8Array | null;
}

interface UserToDelete {
  id: string;
  name: string;
  email: string;
  passwordHash: string | null;
  identities: Identity[];
}

// delete account for real; on any failure in the tx nothing is deleted
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly mail: MailService,
    private readonly sessions: SessionService,
    private readonly lockout: ChangePasswordLockoutService,
    private readonly confirmation: AccountConfirmService,
    private readonly apple: AppleAuthService,
    @InjectQueue(APPLE_REVOKE_QUEUE)
    private readonly appleRevokeQueue: Queue<AppleRevokeJobData>,
  ) {}

  async deleteAccount(
    userId: string,
    input: DeleteAccountInput | undefined,
  ): Promise<void> {
    const user = await this.findUser(userId);
    if (!user) throw accountNotFound();

    await this.confirmation.confirm(user, input, ERROR.CONFIRM_WITH_PASSWORD);
    await this.deleteConfirmed(user, accountNotFound);
  }

  // staff delete: same steps, no user confirm; checks run before apple revoke and in tx
  async deleteByStaff(
    userId: string,
    args: {
      // The staff rules (locks, role checks); throws to refuse. Runs twice, see below.
      check: (tx: Prisma.TransactionClient) => Promise<void>;
      // After `check`, in the deletion's transaction (the audit row).
      inTx: (tx: Prisma.TransactionClient) => Promise<void>;
      notFound: () => Error;
    },
  ): Promise<void> {
    const user = await this.findUser(userId);
    if (!user) throw args.notFound();
    // check before apple revoke (irreversible), and again inside the tx
    await this.prisma.$transaction(args.check);
    await this.deleteConfirmed(user, args.notFound, async (tx) => {
      await args.check(tx);
      await args.inTx(tx);
    });
  }

  private findUser(userId: string): Promise<UserToDelete | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        passwordHash: true,
        identities: {
          select: {
            provider: true,
            providerUserId: true,
            appleRefreshTokenEnc: true,
          },
        },
      },
    });
  }

  // Steps 1–6 for a user whose deletion is confirmed.
  private async deleteConfirmed(
    user: UserToDelete,
    notFound: () => Error,
    inTx?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    const userId = user.id;
    // 1. Sign in with Apple. Decrypt now: the data key goes with the user.
    const appleTokens = await this.appleRefreshTokens(user);
    await this.revokeApple(user.id, appleTokens);

    // hand over owned circles, then the user row cascades the rest
    await this.prisma.$transaction(async (tx) => {
      // lock order: report target → staff-roles → circle → sync locks
      await lockReportTarget(tx, ReportTarget.USER, userId);
      // then the report locks of their testimonies and requests, sorted
      for (const [type, id] of await this.postsOf(tx, userId)) {
        await lockReportTarget(tx, type, id);
      }
      await inTx?.(tx);
      await handOverCirclesOf(tx, userId);
      // Reports about the person go with them (reports they made cascade).
      await tx.report.deleteMany({
        where: { targetType: ReportTarget.USER, targetId: userId },
      });
      // and reports about their testimonies and requests (those cascade below)
      await tx.$executeRaw`
        DELETE FROM "Report"
        WHERE ("targetType" = 'TESTIMONY'
               AND "targetId" IN (SELECT id FROM "Testimony" WHERE "userId" = ${userId}))
           OR ("targetType" = 'CIRCLE_REQUEST'
               AND "targetId" IN (SELECT id FROM "CircleRequest" WHERE "userId" = ${userId}))`;
      // their id out of other audit rows' meta (backend.md §16)
      await stripUserFromAuditMeta(tx, userId);
      // AuditLog keeps its rows; actorId / targetId are plain strings.
      await tx.auditLog.updateMany({
        where: { actorId: userId },
        data: { actorId: null },
      });
      await tx.auditLog.updateMany({
        where: { targetId: userId },
        data: { targetId: null },
      });
      const { count } = await tx.user.deleteMany({ where: { id: userId } });
      // Two deletes at once: the second finds nothing.
      if (count !== 1) throw notFound();
      // Last before commit: if Redis is down this throws and nothing is deleted.
      await redisOr503(this.sessions.revokeAll(userId));
    });
    this.logger.log(`Account ${userId} deleted`);

    await this.afterDelete(user);
  }

  // the user's testimonies and requests, sorted by id
  private async postsOf(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<[ReportTarget, string][]> {
    const testimonies = await tx.testimony.findMany({
      where: { userId },
      select: { id: true },
    });
    const requests = await tx.circleRequest.findMany({
      where: { userId },
      select: { id: true },
    });
    return [
      ...testimonies.map((t): [ReportTarget, string] => [
        ReportTarget.TESTIMONY,
        t.id,
      ]),
      ...requests.map((r): [ReportTarget, string] => [
        ReportTarget.CIRCLE_REQUEST,
        r.id,
      ]),
    ].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  }

  // apple tokens; one that can't be decrypted is logged and skipped
  private async appleRefreshTokens(user: UserToDelete): Promise<string[]> {
    const tokens: string[] = [];
    for (const identity of user.identities) {
      if (identity.provider !== AuthProvider.APPLE) continue;
      if (!identity.appleRefreshTokenEnc) continue;
      try {
        tokens.push(
          await this.crypto.decryptFor(
            user.id,
            identity.appleRefreshTokenEnc,
            APPLE_REFRESH_TOKEN_CONTEXT,
          ),
        );
      } catch (err) {
        this.logger.error(
          `Apple refresh token for user ${user.id} could not be decrypted; not revoked: ${errorName(err)}`,
        );
      }
    }
    return tokens;
  }

  // failed revoke queues a sealed retry before deleting; redis down → 503
  private async revokeApple(userId: string, tokens: string[]): Promise<void> {
    for (const token of tokens) {
      try {
        await this.apple.revokeRefreshToken(token);
        continue;
      } catch (err) {
        // AppleApiError messages hold only the path and status, never the token.
        this.logger.warn(
          `Apple revoke failed for user ${userId}; queuing a retry: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
      await redisOr503(
        withTimeout(
          this.appleRevokeQueue.add(
            APPLE_REVOKE_JOB,
            {
              userId,
              token: this.crypto.sealDetached(token, APPLE_REVOKE_JOB_CONTEXT),
            },
            APPLE_REVOKE_JOB_OPTIONS,
          ),
          MAIL_QUEUE_TIMEOUT_MS,
        ),
      );
    }
  }

  // Clean-up after the user row is gone. Logs problems, never throws.
  private async afterDelete(user: UserToDelete): Promise<void> {
    const { id: userId } = user;
    this.crypto.forget(userId);

    // sweep sessions a racing sign-in may have started
    await this.sessions.revokeAll(userId).catch((err: unknown) => {
      this.logger.warn(
        `Sessions of deleted user ${userId} not swept: ${String(err)}`,
      );
    });
    await this.lockout.clear(userId).catch((err: unknown) => {
      this.logger.warn(
        `Password failures of deleted user ${userId} not cleared: ${String(err)}`,
      );
    });

    try {
      await withTimeout(
        this.mail.send('account-deleted', user.email, { name: user.name }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.error(
        `Account-deleted email not queued for user ${userId}: ${String(err)}`,
      );
    }
  }
}

const accountNotFound = () =>
  new AppException(HttpStatus.UNAUTHORIZED, ERROR.ACCOUNT_NOT_FOUND);

// The error's class name only: a decrypt error must not echo any data.
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown error';
}

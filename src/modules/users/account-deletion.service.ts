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

/**
 * DELETE /v1/me (block 2.7, docs/backend.md section 16). Real deletion, no
 * soft delete: the app says it's permanent and Apple expects it.
 *
 * Confirm first: the password, or for accounts without one a fresh Google /
 * Apple sign-in for an identity already linked to this user. Then, in order:
 *
 * 1. Revoke Sign in with Apple. Each stored token is decrypted while the
 *    user's key still exists; if Apple fails, a retry job with the sealed
 *    token is queued and deletion goes on.
 * 2–5. One transaction: the circles the user owns pass to the oldest admin,
 *    then the oldest member, and circles where they were alone are deleted
 *    (block 4.5, `handOverCirclesOf`); reports about the person (`targetType`
 *    USER) are deleted (reports they made cascade); audit rows lose the user
 *    id, the user row goes and everything else cascades (circle memberships,
 *    requests, testimonies, Amens, push tokens, synced data, …;
 *    CampaignRecipient keeps its row with userId = null). All sessions are revoked inside it, last, so if
 *    Redis is down the transaction rolls back and nothing is deleted (503).
 * 6. After commit (never fails the request, the account is gone): drop the
 *    cached data key, sweep sessions started meanwhile, clear the user's
 *    Redis counters, send the account-deleted email.
 */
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

  /**
   * Staff delete an account (block 5.4, `DELETE /v1/admin/users/:id`): exactly the
   * steps above, without the user's own confirmation (staff have neither their password
   * nor a fresh sign-in; the admin route's role and the audit row stand in for it).
   * `check` (the staff-role lock and rules) runs first on its own, before Apple is
   * revoked, then again with `inTx` (the audit row) inside the deletion's transaction,
   * so the row commits with the deletion or not at all.
   * Unknown, or deleted meanwhile → `notFound()`.
   */
  async deleteByStaff(
    userId: string,
    args: {
      /** The staff rules (locks, role checks); throws to refuse. Runs twice, see below. */
      check: (tx: Prisma.TransactionClient) => Promise<void>;
      /** After `check`, in the deletion's transaction (the audit row). */
      inTx: (tx: Prisma.TransactionClient) => Promise<void>;
      notFound: () => Error;
    },
  ): Promise<void> {
    const user = await this.findUser(userId);
    if (!user) throw args.notFound();
    // The staff checks run once before anything happens (step 1 revokes Sign in
    // with Apple, which can't be undone, so a refused deletion mustn't reach it),
    // and again inside the deletion's transaction, where they hold.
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

  /** Steps 1–6 for a user whose deletion is confirmed. */
  private async deleteConfirmed(
    user: UserToDelete,
    notFound: () => Error,
    inTx?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    const userId = user.id;
    // 1. Sign in with Apple. Decrypt now: the data key goes with the user.
    const appleTokens = await this.appleRefreshTokens(user);
    await this.revokeApple(user.id, appleTokens);

    // 2–5. One transaction. First the circles (block 4.5): each one the user
    // owns passes to its oldest admin, then oldest member (who is told), and
    // a circle where they were alone is deleted. Then memberships, requests,
    // testimonies, Amens, push tokens and all synced data cascade from the
    // user row (see the e2e test that checks every table with a foreign key
    // to User).
    await this.prisma.$transaction(async (tx) => {
      // The person's report lock first (block 5.5's order: the item, then the
      // staff-roles lock, then circles and sync locks), so no report about
      // them is added between the delete below and the commit.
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

  /**
   * Plain Apple refresh tokens of the user's Apple identities. One that
   * can't be decrypted is logged and skipped: it could never be revoked,
   * and it mustn't stop the deletion.
   */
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

  /**
   * Revokes each token with Apple. A failure queues a retry with the token
   * sealed (never plain in Redis). Queuing comes before anything is deleted:
   * if Redis is down too, this is a 503 and the user can simply try again.
   */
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

  /** Clean-up after the user row is gone. Logs problems, never throws. */
  private async afterDelete(user: UserToDelete): Promise<void> {
    const { id: userId } = user;
    this.crypto.forget(userId);

    // A sign-in that raced the deletion could have started a session after
    // the revoke inside the transaction; sweep once more.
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

/** The error's class name only: a decrypt error must not echo any data. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown error';
}

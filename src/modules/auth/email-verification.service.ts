import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { withTimeout } from '../../common/utils/timeout';
import { randomToken, sha256 } from '../../common/utils/token';
import { EmailTokenType } from '../../generated/prisma/client';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AppUser } from '../../types/auth.types';
import { MAIL_QUEUE_TIMEOUT_MS, VERIFY_EMAIL_TTL_MS } from './auth.constants';
import { APP_USER_SELECT, toAppUser } from './auth.mapper';

/** Who a verification email goes to. */
export interface VerifyRecipient {
  id: string;
  name: string;
  email: string;
}

export const linkInvalid = () =>
  new AppException(HttpStatus.BAD_REQUEST, ERROR.LINK_INVALID);

@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  /**
   * Creates a new verify link for the user's current email and queues the
   * email. Unused older verify links stop working. Throws if the email
   * can't be queued (the new token is kept; asking again replaces it).
   */
  async issue(user: VerifyRecipient): Promise<void> {
    const token = randomToken();
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.emailToken.deleteMany({
        where: { userId: user.id, type: EmailTokenType.VERIFY_EMAIL },
      }),
      this.prisma.emailToken.create({
        data: {
          userId: user.id,
          type: EmailTokenType.VERIFY_EMAIL,
          tokenHash: sha256(token),
          expiresAt: new Date(now.getTime() + VERIFY_EMAIL_TTL_MS),
        },
      }),
    ]);
    await withTimeout(
      this.mail.send('verify-email', user.email, { name: user.name, token }),
      MAIL_QUEUE_TIMEOUT_MS,
    );
  }

  /**
   * Sign-up's emails: welcome, then the verify link. Never throws: the
   * account and session already exist, and the user can ask for a new link
   * from the app, so a mail outage is logged instead of failing sign-up.
   */
  async sendSignUpEmails(user: VerifyRecipient): Promise<void> {
    try {
      await withTimeout(
        this.mail.send('welcome', user.email, { name: user.name }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.error(
        `Welcome email not queued for user ${user.id}: ${String(err)}`,
      );
    }
    try {
      await this.issue(user);
    } catch (err) {
      this.logger.error(
        `Verify email not queued for user ${user.id}: ${String(err)}`,
      );
    }
  }

  /**
   * POST /auth/verify-email. Unknown, expired, used and wrong-type tokens all
   * give the same LINK_INVALID. Two requests with the same token at once:
   * the conditional update lets exactly one through.
   */
  async verify(token: string): Promise<AppUser> {
    const tokenHash = sha256(token);
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const row = await tx.emailToken.findUnique({
        where: { tokenHash },
        select: { id: true, userId: true },
      });
      if (!row) throw linkInvalid();

      const { count } = await tx.emailToken.updateMany({
        where: {
          id: row.id,
          type: EmailTokenType.VERIFY_EMAIL,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      if (count !== 1) throw linkInvalid();

      // Keep the first verification time if the user was already verified.
      await tx.user.updateMany({
        where: { id: row.userId, emailVerifiedAt: null },
        data: { emailVerifiedAt: now },
      });
      const user = await tx.user.findUniqueOrThrow({
        where: { id: row.userId },
        select: APP_USER_SELECT,
      });
      return toAppUser(user);
    });
  }

  /**
   * POST /auth/verify-email/resend. Does nothing for a verified user.
   * Returns whether an email was queued.
   */
  async resend(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, emailVerifiedAt: true },
    });
    if (!user) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.ACCOUNT_NOT_FOUND);
    }
    if (user.emailVerifiedAt) return false;
    try {
      await this.issue(user);
    } catch (err) {
      this.logger.error(
        `Verify email not queued for user ${user.id}: ${String(err)}`,
      );
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }
    return true;
  }
}

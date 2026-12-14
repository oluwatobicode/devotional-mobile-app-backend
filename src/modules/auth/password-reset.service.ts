import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import {
  checkPasswordStrength,
  hashPassword,
} from '../../common/utils/password';
import { withTimeout } from '../../common/utils/timeout';
import { randomToken, sha256 } from '../../common/utils/token';
import { EmailTokenType } from '../../generated/prisma/client';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  FORGOT_PASSWORD_MAX_PER_WINDOW,
  FORGOT_PASSWORD_WINDOW_SEC,
  MAIL_QUEUE_TIMEOUT_MS,
  REDIS_KEYS,
  RESET_PASSWORD_TTL_MS,
} from './auth.constants';
import { linkInvalid } from './email-verification.service';
import { SessionService } from './session.service';
import { SignInLockoutService } from './sign-in-lockout.service';

/**
 * Forgot / reset password (docs/backend.md section 6). A reset link works for
 * 1 hour, once; only its SHA-256 is stored. A reset signs out every session.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly mail: MailService,
    private readonly sessions: SessionService,
    private readonly lockout: SignInLockoutService,
  ) {}

  /**
   * POST /auth/forgot-password. Answers the same for every email, so it never
   * reveals which addresses have accounts. Sends a reset link only to an
   * account with a password, at most 3 an hour per address. Accounts that
   * only use Google / Apple have no password to reset, so they get an email
   * saying how they sign in instead (same answer to the caller either way).
   */
  async request(email: string): Promise<void> {
    // Counted for every address, known or not, before looking anything up.
    if (!(await this.withinEmailLimit(email))) return;

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        name: true,
        email: true,
        passwordHash: true,
        identities: { select: { provider: true } },
      },
    });
    if (!user) return;
    if (!user.passwordHash) {
      await this.sendSignInMethod(user);
      return;
    }

    const token = randomToken();
    await this.prisma.emailToken.create({
      data: {
        userId: user.id,
        type: EmailTokenType.RESET_PASSWORD,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + RESET_PASSWORD_TTL_MS),
      },
    });
    try {
      await withTimeout(
        this.mail.send('reset-password', user.email, {
          name: user.name,
          token,
        }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      // Still the same answer: an error here would reveal the account exists.
      this.logger.error(
        `Reset email not queued for user ${user.id}: ${String(err)}`,
      );
    }
  }

  /** Tells a Google / Apple-only account how it signs in. Never throws. */
  private async sendSignInMethod(user: {
    id: string;
    name: string;
    email: string;
    identities: { provider: string }[];
  }): Promise<void> {
    const providers = new Set(user.identities.map((i) => i.provider));
    const method =
      providers.has('GOOGLE') && !providers.has('APPLE')
        ? 'Google'
        : providers.has('APPLE') && !providers.has('GOOGLE')
          ? 'Apple'
          : 'Google or Apple';
    try {
      await withTimeout(
        this.mail.send('sign-in-method', user.email, {
          name: user.name,
          method,
        }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.error(
        `Sign-in method email not queued for user ${user.id}: ${String(err)}`,
      );
    }
  }

  /**
   * POST /auth/reset-password. A weak password is refused before the token
   * is spent, so the user can try again with the same link. Two resets with
   * the same token at once: the conditional update lets exactly one through.
   */
  async reset(token: string, password: string): Promise<void> {
    const tokenHash = sha256(token);
    const found = await this.prisma.emailToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        type: true,
        usedAt: true,
        expiresAt: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
    if (
      !found ||
      found.type !== EmailTokenType.RESET_PASSWORD ||
      found.usedAt ||
      found.expiresAt <= new Date()
    ) {
      throw linkInvalid();
    }
    const { user } = found;

    const weak = checkPasswordStrength(password, user);
    if (weak) {
      throw new AppException(HttpStatus.BAD_REQUEST, {
        code: ERROR.WEAK_PASSWORD.code,
        message: weak,
      });
    }
    const passwordHash = await hashPassword(password);

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.emailToken.updateMany({
        where: { id: found.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (count !== 1) throw linkInvalid();

      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash },
      });
      // Every other reset link for this user stops working too.
      await tx.emailToken.updateMany({
        where: {
          userId: user.id,
          type: EmailTokenType.RESET_PASSWORD,
          usedAt: null,
        },
        data: { usedAt: now },
      });
      // Sign out everywhere before committing: if Redis is down the reset
      // rolls back (and the link still works) rather than leaving sessions.
      try {
        await this.sessions.revokeAll(user.id);
      } catch (err) {
        this.logger.warn(`Redis unavailable for reset: ${String(err)}`);
        throw new AppException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ERROR.AUTH_UNAVAILABLE,
        );
      }
    });
    // The new password works from anywhere at once.
    await this.lockout.clearForEmail(user.email).catch((err: unknown) => {
      this.logger.warn(`Sign-in lockout not cleared: ${String(err)}`);
    });
    try {
      await withTimeout(
        this.mail.send('password-changed', user.email, { name: user.name }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.error(
        `Password-changed email not queued for user ${user.id}: ${String(err)}`,
      );
    }
  }

  /** Counts a forgot-password request; false once the address is over 3 an hour. */
  private async withinEmailLimit(email: string): Promise<boolean> {
    const key = REDIS_KEYS.forgotPassword(sha256(email));
    let count: number;
    try {
      const result = await this.redis.client
        .multi()
        .incr(key)
        .expire(key, FORGOT_PASSWORD_WINDOW_SEC, 'NX')
        .exec();
      count = Number(result?.[0]?.[1]) || 0;
    } catch (err) {
      // Same for every address, so it reveals nothing; mail needs Redis anyway.
      this.logger.warn(`Redis unavailable for forgot-password: ${String(err)}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }
    return count > 0 && count <= FORGOT_PASSWORD_MAX_PER_WINDOW;
  }
}

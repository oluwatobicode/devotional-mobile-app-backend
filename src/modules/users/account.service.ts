import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import type { AuthContext } from '../../common/types/request.types';
import {
  checkPasswordStrength,
  hashPassword,
  verifyPassword,
} from '../../common/utils/password';
import { withTimeout } from '../../common/utils/timeout';
import {
  AuthProvider,
  EmailTokenType,
  type Prisma,
} from '../../generated/prisma/client';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AppUser, MeResult, SignInMethod } from '../../types/auth.types';
import { MAIL_QUEUE_TIMEOUT_MS } from '../auth/auth.constants';
import {
  APP_USER_SELECT,
  toAppUser,
  type AppUserFields,
} from '../auth/auth.mapper';
import { isUniqueViolation, redisOr503 } from '../auth/auth.service';
import { EmailVerificationService } from '../auth/email-verification.service';
import { SessionService } from '../auth/session.service';
import { AccountConfirmService } from './account-confirm.service';
import { ChangePasswordLockoutService } from './change-password-lockout.service';
import type { ChangePasswordInput, UpdateMeInput } from './dto/me.dto';

const PROVIDER_METHOD: Record<AuthProvider, SignInMethod> = {
  [AuthProvider.GOOGLE]: 'google',
  [AuthProvider.APPLE]: 'apple',
};

const accountNotFound = () =>
  new AppException(HttpStatus.UNAUTHORIZED, ERROR.ACCOUNT_NOT_FOUND);
const emailInUse = () =>
  new AppException(HttpStatus.CONFLICT, ERROR.EMAIL_IN_USE);

/**
 * The signed-in user's own account (block 2.6): profile, email change and
 * password change. Account deletion (2.7) lives beside it.
 */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly sessions: SessionService,
    private readonly verification: EmailVerificationService,
    private readonly lockout: ChangePasswordLockoutService,
    private readonly confirmation: AccountConfirmService,
  ) {}

  /** GET /v1/me */
  async getMe(userId: string): Promise<MeResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        ...APP_USER_SELECT,
        passwordHash: true,
        identities: { select: { provider: true } },
      },
    });
    if (!user) throw accountNotFound();

    const methods = new Set<SignInMethod>();
    if (user.passwordHash) methods.add('password');
    for (const { provider } of user.identities) {
      methods.add(PROVIDER_METHOD[provider]);
    }
    const order: SignInMethod[] = ['password', 'google', 'apple'];
    return {
      user: toAppUser(user),
      signInMethods: order.filter((m) => methods.has(m)),
    };
  }

  /**
   * PATCH /v1/me. Changing the email needs the current password (or, for
   * accounts without one, a fresh Google / Apple sign-in); other fields
   * need nothing. A new email is saved unverified, in one transaction with
   * retiring the links sent to the old address; then a verify link goes to
   * the new address and a notice to the old one. Mail problems are logged,
   * never fail the request (the user can ask for a new link from the app).
   * Linked Google / Apple identities keep the email they came with.
   */
  async updateMe(userId: string, input: UpdateMeInput): Promise<AppUser> {
    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        passwordHash: true,
        identities: { select: { provider: true, providerUserId: true } },
      },
    });
    if (!current) throw accountNotFound();

    // Both sides are trimmed and lower-cased, so this is case-insensitive.
    const newEmail =
      input.email !== undefined && input.email !== current.email
        ? input.email
        : undefined;
    // A new email decides where reset links go: prove it's the user first,
    // before anything (even "Email already in use") is answered.
    if (newEmail) {
      await this.confirmation.confirm(
        current,
        input.confirm,
        ERROR.CURRENT_PASSWORD_REQUIRED,
      );
    }
    const data: Prisma.UserUpdateInput = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.campus !== undefined) data.campus = input.campus;
    if (input.timezone !== undefined) data.timezone = input.timezone;
    if (newEmail) {
      data.email = newEmail;
      data.emailVerifiedAt = null;
    }

    let user: AppUserFields;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        if (newEmail) {
          const taken = await tx.user.findUnique({
            where: { email: newEmail },
            select: { id: true },
          });
          if (taken) throw emailInUse();
          // Links sent to the old address stop working: an old verify link
          // must not confirm the new address, and a reset link belongs to
          // the address it was sent to.
          await tx.emailToken.deleteMany({
            where: { userId, type: EmailTokenType.VERIFY_EMAIL },
          });
          await tx.emailToken.updateMany({
            where: {
              userId,
              type: EmailTokenType.RESET_PASSWORD,
              usedAt: null,
            },
            data: { usedAt: new Date() },
          });
        }
        return tx.user.update({
          where: { id: userId },
          data,
          select: APP_USER_SELECT,
        });
      });
    } catch (err) {
      // Two users taking the same new address at once: the second loses here.
      if (isUniqueViolation(err)) throw emailInUse();
      throw err;
    }

    if (newEmail) await this.sendEmailChangedMail(current.email, user);
    return toAppUser(user);
  }

  /** Verify link to the new address, notice to the old one. Never throws. */
  private async sendEmailChangedMail(
    oldEmail: string,
    user: { id: string; name: string; email: string },
  ): Promise<void> {
    try {
      await this.verification.issue(user);
    } catch (err) {
      this.logger.error(
        `Verify email not queued for user ${user.id}: ${String(err)}`,
      );
    }
    try {
      await withTimeout(
        this.mail.send('email-changed', oldEmail, {
          name: user.name,
          newEmail: user.email,
        }),
        MAIL_QUEUE_TIMEOUT_MS,
      );
    } catch (err) {
      this.logger.error(
        `Email-changed notice not queued for user ${user.id}: ${String(err)}`,
      );
    }
  }

  /**
   * POST /v1/me/password. A wrong current password is a 400 (never 401: the
   * app must not sign the user out) and counts towards a per-user pause.
   * On success every other session is signed out; this one stays.
   */
  async changePassword(
    auth: AuthContext,
    input: ChangePasswordInput,
  ): Promise<void> {
    const { userId, sessionId } = auth;
    // Counted before the check, so parallel guesses can't slip past it.
    await redisOr503(this.lockout.beginAttempt(userId));

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, passwordHash: true },
    });
    if (!user) throw accountNotFound();
    if (!user.passwordHash) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.NO_PASSWORD);
    }

    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.WRONG_PASSWORD);
    }
    // The right password: a weak or reused new one mustn't count as a guess.
    await this.clearFailures(userId);
    if (await verifyPassword(input.newPassword, user.passwordHash)) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.SAME_PASSWORD);
    }
    const weak = checkPasswordStrength(input.newPassword, user);
    if (weak) {
      throw new AppException(HttpStatus.BAD_REQUEST, {
        code: ERROR.WEAK_PASSWORD.code,
        message: weak,
      });
    }
    const passwordHash = await hashPassword(input.newPassword);

    await this.prisma.$transaction(async (tx) => {
      // Only if the password is still the one we checked: two changes at
      // once can't both pass the current-password check.
      const { count } = await tx.user.updateMany({
        where: { id: userId, passwordHash: user.passwordHash },
        data: { passwordHash },
      });
      if (count !== 1) {
        throw new AppException(HttpStatus.BAD_REQUEST, ERROR.WRONG_PASSWORD);
      }
      // Reset links asked for before the change stop working.
      await tx.emailToken.updateMany({
        where: { userId, type: EmailTokenType.RESET_PASSWORD, usedAt: null },
        data: { usedAt: new Date() },
      });
      // Sign out the other phones before committing: if Redis is down the
      // change rolls back rather than leaving them signed in.
      await redisOr503(this.sessions.revokeAll(userId, sessionId));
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

  private async clearFailures(userId: string): Promise<void> {
    await this.lockout.clear(userId).catch((err: unknown) => {
      this.logger.warn(`Change-password failures not cleared: ${String(err)}`);
    });
  }
}

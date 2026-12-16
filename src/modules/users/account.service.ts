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

// signed-in user's own account: profile, email and password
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

  // GET /v1/me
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

  // email change needs re-confirm; mail errors are logged, never fail the request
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
    // confirm before answering anything about a new email (even "in use")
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
          // retire links sent to the old address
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

  // Verify link to the new address, notice to the old one. Never throws.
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

  // wrong current password is 400 (never 401) and counts toward a pause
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
      // only if the password is unchanged, so two changes can't both pass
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
      // revoke other sessions before commit: redis down rolls the change back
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

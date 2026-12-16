import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import {
  AppException,
  type ErrorBody,
} from '../../common/errors/app.exception';
import { verifyPassword } from '../../common/utils/password';
import { AuthProvider } from '../../generated/prisma/client';
import { AppleAuthService, AppleTokenError } from '../auth/apple-auth.service';
import {
  REAUTH_CLOCK_SKEW_SEC,
  REAUTH_MAX_AGE_SEC,
} from '../auth/auth.constants';
import { redisOr503 } from '../auth/auth.service';
import {
  GoogleAuthService,
  GoogleTokenError,
} from '../auth/google-auth.service';
import { ChangePasswordLockoutService } from './change-password-lockout.service';

// A fresh Google / Apple sign-in, for accounts without a password.
export type ProviderConfirmation =
  | { provider: 'google'; idToken: string }
  | { provider: 'apple'; identityToken: string };

// How the user proves it's them before a sensitive change.
export type Confirmation = { password: string } | ProviderConfirmation;

// What confirming needs to know about the account.
export interface ConfirmableUser {
  id: string;
  passwordHash: string | null;
  identities: { provider: AuthProvider; providerUserId: string }[];
}

const LABEL: Record<AuthProvider, string> = {
  GOOGLE: 'Google',
  APPLE: 'Apple',
};
const PROVIDER: Record<'google' | 'apple', AuthProvider> = {
  google: AuthProvider.GOOGLE,
  apple: AuthProvider.APPLE,
};

// re-confirm before sensitive changes; shares change-password lockout; never log secrets
@Injectable()
export class AccountConfirmService {
  private readonly logger = new Logger(AccountConfirmService.name);

  constructor(
    private readonly lockout: ChangePasswordLockoutService,
    private readonly google: GoogleAuthService,
    private readonly apple: AppleAuthService,
  ) {}

  // throws unless input proves it's the user
  async confirm(
    user: ConfirmableUser,
    input: Confirmation | undefined,
    passwordMissing: ErrorBody,
  ): Promise<void> {
    if (user.passwordHash) {
      if (!input || !('password' in input)) {
        throw new AppException(HttpStatus.BAD_REQUEST, passwordMissing);
      }
      await this.confirmPassword(user.id, user.passwordHash, input.password);
      return;
    }
    if (!input || 'password' in input) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        ERROR.CONFIRM_WITH_PROVIDER,
      );
    }
    await this.confirmProvider(user, input);
  }

  // Counts the try first (parallel guesses can't slip past), clears it if right.
  private async confirmPassword(
    userId: string,
    passwordHash: string,
    password: string,
  ): Promise<void> {
    await redisOr503(this.lockout.beginAttempt(userId));
    if (!(await verifyPassword(password, passwordHash))) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.WRONG_PASSWORD);
    }
    await this.lockout.clear(userId).catch((err: unknown) => {
      this.logger.warn(`Password failures not cleared: ${String(err)}`);
    });
  }

  private async confirmProvider(
    user: ConfirmableUser,
    input: ProviderConfirmation,
    now: Date = new Date(),
  ): Promise<void> {
    const provider = PROVIDER[input.provider];
    const linked = user.identities.filter((i) => i.provider === provider);
    if (!linked.length) {
      throw withProvider(
        HttpStatus.BAD_REQUEST,
        ERROR.PROVIDER_NOT_LINKED,
        provider,
      );
    }
    const { sub, issuedAt } = await this.verifiedToken(input);
    if (!linked.some((i) => i.providerUserId === sub)) {
      this.logger.warn(
        `Confirmation for user ${user.id} refused: ${LABEL[provider]} sign-in for another identity`,
      );
      throw withProvider(HttpStatus.BAD_REQUEST, ERROR.REAUTH_FAILED, provider);
    }
    // provider token must be issued in the last 5 minutes
    if (!isFresh(issuedAt, now)) {
      this.logger.warn(
        `Confirmation for user ${user.id} refused: ${LABEL[provider]} sign-in is not fresh`,
      );
      throw withProvider(HttpStatus.BAD_REQUEST, ERROR.REAUTH_FAILED, provider);
    }
  }

  // The provider's `sub` and `iat` for a token; 400 if the token isn't valid.
  private async verifiedToken(
    input: ProviderConfirmation,
  ): Promise<{ sub: string; issuedAt?: number }> {
    const provider = PROVIDER[input.provider];
    try {
      if (input.provider === 'google') {
        if (!this.google.isConfigured()) throw unavailable(provider);
        return await this.google.verifyIdToken(input.idToken);
      }
      if (!this.apple.isConfigured()) throw unavailable(provider);
      return await this.apple.verifyIdentityToken(input.identityToken);
    } catch (err) {
      if (err instanceof GoogleTokenError || err instanceof AppleTokenError) {
        throw withProvider(
          HttpStatus.BAD_REQUEST,
          ERROR.REAUTH_FAILED,
          provider,
        );
      }
      throw err;
    }
  }
}

// Issued within REAUTH_MAX_AGE_SEC (a little clock skew into the future is fine).
export function isFresh(issuedAt: number | undefined, now: Date): boolean {
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return false;
  const age = now.getTime() / 1000 - issuedAt;
  return age <= REAUTH_MAX_AGE_SEC && age >= -REAUTH_CLOCK_SKEW_SEC;
}

function withProvider(
  status: HttpStatus,
  base: ErrorBody,
  provider: AuthProvider,
): AppException {
  return new AppException(status, {
    code: base.code,
    message: base.message.replace('Google', LABEL[provider]),
  });
}

const unavailable = (provider: AuthProvider) =>
  new AppException(HttpStatus.SERVICE_UNAVAILABLE, {
    code: ERROR.SIGN_IN_METHOD_UNAVAILABLE.code,
    message: `Confirming with ${LABEL[provider]} isn’t available right now. Please try again later.`,
  });

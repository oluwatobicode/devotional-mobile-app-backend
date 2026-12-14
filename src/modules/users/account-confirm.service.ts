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

/** A fresh Google / Apple sign-in, for accounts without a password. */
export type ProviderConfirmation =
  | { provider: 'google'; idToken: string }
  | { provider: 'apple'; identityToken: string };

/** How the user proves it's them before a sensitive change. */
export type Confirmation = { password: string } | ProviderConfirmation;

/** What confirming needs to know about the account. */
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

/**
 * Re-confirms the signed-in user before a sensitive change (delete account,
 * change email): the password for accounts with one, otherwise a fresh
 * Google / Apple sign-in (token `iat` within the last 5 minutes) with an
 * identity already linked to the account.
 *
 * Password tries share ChangePasswordLockoutService's counter with change
 * password, so every place gets the same 5 tries per 15 minutes in all.
 * Neither the password nor provider tokens are ever logged.
 */
@Injectable()
export class AccountConfirmService {
  private readonly logger = new Logger(AccountConfirmService.name);

  constructor(
    private readonly lockout: ChangePasswordLockoutService,
    private readonly google: GoogleAuthService,
    private readonly apple: AppleAuthService,
  ) {}

  /**
   * Throws unless `input` proves it's the user. `passwordMissing` is the
   * error for a password account that sent no password (each endpoint
   * words it for its own screen).
   */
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

  /** Counts the try first (parallel guesses can't slip past), clears it if right. */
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
    // A token the phone kept from an earlier sign-in doesn't prove the
    // person is here now: it must have been issued in the last 5 minutes.
    if (!isFresh(issuedAt, now)) {
      this.logger.warn(
        `Confirmation for user ${user.id} refused: ${LABEL[provider]} sign-in is not fresh`,
      );
      throw withProvider(HttpStatus.BAD_REQUEST, ERROR.REAUTH_FAILED, provider);
    }
  }

  /** The provider's `sub` and `iat` for a token; 400 if the token isn't valid. */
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

/** Issued within REAUTH_MAX_AGE_SEC (a little clock skew into the future is fine). */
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

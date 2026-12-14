import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { CryptoService } from '../../common/crypto/crypto.service';
import { AppException } from '../../common/errors/app.exception';
import { AuthProvider } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthResult } from '../../types/auth.types';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  AppleAuthService,
  AppleTokenError,
  type AppleProfile,
} from './apple-auth.service';
import { APP_USER_SELECT, type AppUserFields } from './auth.mapper';
import { AuthService, isUniqueViolation } from './auth.service';
import type {
  AppleSignInInput,
  GoogleSignInInput,
} from './dto/social-auth.dto';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from './google-auth.service';
import { newUserData } from './new-user';
import type { SessionDevice } from './session.service';

/** Name for a new account when the provider gives none (Apple after the first try). */
export const FALLBACK_NAME = 'Friend';

const LABEL: Record<AuthProvider, string> = {
  GOOGLE: 'Google',
  APPLE: 'Apple',
};

/** A person the provider vouched for, in one shape for both providers. */
interface VerifiedIdentity {
  provider: AuthProvider;
  /** The provider's stable user id (`sub`). */
  sub: string;
  email?: string;
  /** The provider says it checked this email. */
  emailVerified: boolean;
  /** For a new account only; never overwrites an existing name. */
  name?: string;
}

interface Resolved {
  user: AppUserFields;
  identityId: string;
  how: 'returning' | 'linked' | 'created';
}

/**
 * Google and Apple sign-in (docs/backend.md section 6, block 2.5):
 *
 * 1. a known identity (provider + sub) signs in its user;
 * 2. a new identity whose email has an account links to it only when both
 *    sides verified the email; otherwise ACCOUNT_EXISTS;
 * 3. otherwise a new account is made (no password), only when the provider
 *    verified the email (SOCIAL_EMAIL_UNVERIFIED otherwise).
 *
 * Every path ends in AuthService.startSession, so the response is the same as
 * email sign-in.
 */
@Injectable()
export class SocialAuthService {
  private readonly logger = new Logger(SocialAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly auth: AuthService,
    private readonly google: GoogleAuthService,
    private readonly apple: AppleAuthService,
  ) {}

  async signInWithGoogle(
    input: GoogleSignInInput,
    device: SessionDevice,
  ): Promise<AuthResult> {
    if (!this.google.isConfigured()) throw unavailable('GOOGLE');

    let profile: GoogleProfile;
    try {
      profile = await this.google.verifyIdToken(input.idToken);
    } catch (err) {
      if (err instanceof GoogleTokenError) throw signInFailed('GOOGLE');
      throw err;
    }

    const { user } = await this.resolve(
      {
        provider: 'GOOGLE',
        sub: profile.sub,
        email: profile.email,
        emailVerified: profile.emailVerified,
        name: profile.name,
      },
      input.timezone,
    );
    return this.auth.startSession(user, device);
  }

  async signInWithApple(
    input: AppleSignInInput,
    device: SessionDevice,
  ): Promise<AuthResult> {
    if (!this.apple.isConfigured()) throw unavailable('APPLE');

    let profile: AppleProfile;
    try {
      profile = await this.apple.verifyIdentityToken(input.identityToken);
    } catch (err) {
      if (err instanceof AppleTokenError) throw signInFailed('APPLE');
      throw err;
    }

    const { user, identityId } = await this.resolve(
      {
        provider: 'APPLE',
        sub: profile.sub,
        email: profile.email,
        emailVerified: profile.emailVerified,
        name: input.name,
      },
      input.timezone,
    );

    if (input.authorizationCode) {
      await this.storeAppleRefreshToken(
        user.id,
        identityId,
        input.authorizationCode,
      );
    }
    return this.auth.startSession(user, device);
  }

  /** Finds, links or creates the user for a verified identity. */
  private async resolve(
    identity: VerifiedIdentity,
    timezone: string | undefined,
    retried = false,
  ): Promise<Resolved> {
    const { provider, sub, email } = identity;

    const known = await this.prisma.authIdentity.findUnique({
      where: { provider_providerUserId: { provider, providerUserId: sub } },
      select: { id: true, email: true, user: { select: APP_USER_SELECT } },
    });
    if (known) {
      // Keep the provider's latest address (Apple often sends none: keep ours).
      if (email && email !== known.email) {
        await this.prisma.authIdentity.update({
          where: { id: known.id },
          data: { email },
        });
      }
      return { user: known.user, identityId: known.id, how: 'returning' };
    }

    // A first sign-in must tell us who it is: User.email is required.
    if (!email) throw emailMissing(provider);

    try {
      const existing = await this.prisma.user.findUnique({
        where: { email },
        select: APP_USER_SELECT,
      });
      if (existing) {
        // Both sides must have verified the address, or someone could sign up
        // with another person's email and wait for their Google sign-in.
        if (!identity.emailVerified || !existing.emailVerifiedAt) {
          throw accountExists(provider);
        }
        const linked = await this.prisma.authIdentity.create({
          data: { userId: existing.id, provider, providerUserId: sub, email },
          select: { id: true },
        });
        this.logger.log(`Linked ${LABEL[provider]} to user ${existing.id}`);
        return { user: existing, identityId: linked.id, how: 'linked' };
      }

      // A new account takes the address only if the provider checked it:
      // otherwise anyone could hold someone else's email, and its owner could
      // then never sign up, reset or link.
      if (!identity.emailVerified) throw emailUnverified(provider);

      const created = await this.prisma.user.create({
        data: {
          ...newUserData(this.crypto, {
            email,
            name: identity.name || FALLBACK_NAME,
            passwordHash: null,
            emailVerifiedAt: new Date(),
            timezone,
          }),
          identities: { create: { provider, providerUserId: sub, email } },
        },
        select: { ...APP_USER_SELECT, identities: { select: { id: true } } },
      });
      const { identities, ...user } = created;
      return { user, identityId: identities[0].id, how: 'created' };
    } catch (err) {
      // The same person signing in twice at once (or sign-up racing with this):
      // the loser's write hits a unique index. Look again once.
      if (!retried && isUniqueViolation(err)) {
        return this.resolve(identity, timezone, true);
      }
      throw err;
    }
  }

  /**
   * Swaps Apple's authorization code for a refresh token and stores it
   * encrypted with the user's key. A failure here never blocks sign-in: the
   * person proved who they are with the identity token, and Apple sends a new
   * code on their next sign-in. Without a stored token the link can't be
   * revoked on deletion, so it's logged as a warning.
   */
  private async storeAppleRefreshToken(
    userId: string,
    identityId: string,
    authorizationCode: string,
  ): Promise<void> {
    if (!this.apple.canExchangeCodes()) {
      this.logger.warn(
        'Apple authorization code not exchanged: APPLE_TEAM_ID, APPLE_KEY_ID or APPLE_PRIVATE_KEY is not set',
      );
      return;
    }
    try {
      const refreshToken = await this.apple.exchangeCode(authorizationCode);
      const encrypted = await this.crypto.encryptFor(
        userId,
        refreshToken,
        APPLE_REFRESH_TOKEN_CONTEXT,
      );
      await this.prisma.authIdentity.update({
        where: { id: identityId },
        data: { appleRefreshTokenEnc: Uint8Array.from(encrypted) },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Apple code exchange failed for user ${userId}; signing in anyway: ${reason}`,
      );
    }
  }
}

function withProvider(
  base: { code: string; message: string },
  provider: AuthProvider,
): { code: string; message: string } {
  return {
    code: base.code,
    message: base.message.replaceAll('Google', LABEL[provider]),
  };
}

const unavailable = (provider: AuthProvider) =>
  new AppException(
    HttpStatus.SERVICE_UNAVAILABLE,
    withProvider(ERROR.SIGN_IN_METHOD_UNAVAILABLE, provider),
  );

const signInFailed = (provider: AuthProvider) =>
  new AppException(
    HttpStatus.UNAUTHORIZED,
    withProvider(ERROR.SOCIAL_SIGN_IN_FAILED, provider),
  );

const accountExists = (provider: AuthProvider) =>
  new AppException(
    HttpStatus.CONFLICT,
    withProvider(ERROR.ACCOUNT_EXISTS, provider),
  );

const emailUnverified = (provider: AuthProvider) =>
  new AppException(
    HttpStatus.BAD_REQUEST,
    withProvider(ERROR.SOCIAL_EMAIL_UNVERIFIED, provider),
  );

const emailMissing = (provider: AuthProvider) =>
  new AppException(
    HttpStatus.BAD_REQUEST,
    provider === 'APPLE'
      ? {
          code: ERROR.SOCIAL_EMAIL_MISSING.code,
          message:
            'Apple didn’t share your email address with us. In your iPhone’s Settings, open your name → Sign in with Apple, stop using Lamba there, then try again.',
        }
      : ERROR.SOCIAL_EMAIL_MISSING,
  );

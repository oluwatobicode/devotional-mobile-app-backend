import { Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { hashPassword } from '../../common/utils/password';
import { AuthProvider } from '../../generated/prisma/client';
import {
  AppleTokenError,
  type AppleAuthService,
} from '../auth/apple-auth.service';
import {
  GoogleTokenError,
  type GoogleAuthService,
} from '../auth/google-auth.service';
import {
  AccountConfirmService,
  type ConfirmableUser,
} from './account-confirm.service';
import type { ChangePasswordLockoutService } from './change-password-lockout.service';

const PASSWORD = 'quiet morning bread 7';

/**
 * Fake provider tokens: `g:<sub>` / `a:<sub>`, issued just now; `@<n>` after
 * the sub = issued n seconds ago (negative: in the future); `@none` = no iat.
 */
function fakeProfile(token: string) {
  const [sub, age] = token.slice(2).split('@');
  const now = Math.floor(Date.now() / 1000);
  const issuedAt =
    age === 'none' ? undefined : now - (age === undefined ? 0 : Number(age));
  return { sub, issuedAt, emailVerified: true };
}

function setup() {
  const calls: string[] = [];
  const lockout = {
    beginAttempt: jest.fn(() => {
      calls.push('beginAttempt');
      return Promise.resolve();
    }),
    clear: jest.fn(() => {
      calls.push('clear');
      return Promise.resolve();
    }),
  };
  const google = {
    isConfigured: jest.fn(() => true),
    verifyIdToken: jest.fn((token: string) =>
      token.startsWith('g:')
        ? Promise.resolve(fakeProfile(token))
        : Promise.reject(new GoogleTokenError('bad')),
    ),
  };
  const apple = {
    isConfigured: jest.fn(() => true),
    verifyIdentityToken: jest.fn((token: string) =>
      token.startsWith('a:')
        ? Promise.resolve(fakeProfile(token))
        : Promise.reject(new AppleTokenError('bad')),
    ),
  };
  const service = new AccountConfirmService(
    lockout as unknown as ChangePasswordLockoutService,
    google as unknown as GoogleAuthService,
    apple as unknown as AppleAuthService,
  );
  return { service, lockout, google, apple, calls };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AppException) return err.error.code;
    throw err;
  }
  return 'OK';
}

describe('AccountConfirmService', () => {
  let passwordUser: ConfirmableUser;
  const socialUser: ConfirmableUser = {
    id: 'u-social',
    passwordHash: null,
    identities: [{ provider: AuthProvider.GOOGLE, providerUserId: 'g-sub-1' }],
  };

  beforeAll(async () => {
    passwordUser = {
      id: 'u-pw',
      passwordHash: await hashPassword(PASSWORD),
      identities: [],
    };
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('password accounts', () => {
    it('refuses a missing password with the caller’s error, without counting a try', async () => {
      const { service, lockout } = setup();
      expect(
        await codeOf(
          service.confirm(
            passwordUser,
            undefined,
            ERROR.CURRENT_PASSWORD_REQUIRED,
          ),
        ),
      ).toBe('CURRENT_PASSWORD_REQUIRED');
      expect(
        await codeOf(
          service.confirm(
            passwordUser,
            { provider: 'google', idToken: 'g:x' },
            ERROR.CONFIRM_WITH_PASSWORD,
          ),
        ),
      ).toBe('CONFIRM_WITH_PASSWORD');
      expect(lockout.beginAttempt).not.toHaveBeenCalled();
    });

    it('counts the try before checking, and a wrong password stays counted', async () => {
      const { service, lockout, calls } = setup();
      expect(
        await codeOf(
          service.confirm(
            passwordUser,
            { password: 'wrong' },
            ERROR.CURRENT_PASSWORD_REQUIRED,
          ),
        ),
      ).toBe('WRONG_PASSWORD');
      expect(lockout.beginAttempt).toHaveBeenCalledWith('u-pw');
      expect(calls).toEqual(['beginAttempt']);
    });

    it('the right password passes and clears the count', async () => {
      const { service, calls } = setup();
      await expect(
        service.confirm(
          passwordUser,
          { password: PASSWORD },
          ERROR.CURRENT_PASSWORD_REQUIRED,
        ),
      ).resolves.toBeUndefined();
      expect(calls).toEqual(['beginAttempt', 'clear']);
    });

    it('a pause (429) stops before the password is checked', async () => {
      const { service, lockout } = setup();
      const locked = new AppException(429, ERROR.TOO_MANY_ATTEMPTS);
      lockout.beginAttempt.mockRejectedValueOnce(locked);
      await expect(
        service.confirm(
          passwordUser,
          { password: PASSWORD },
          ERROR.CURRENT_PASSWORD_REQUIRED,
        ),
      ).rejects.toBe(locked);
      expect(lockout.clear).not.toHaveBeenCalled();
    });
  });

  describe('accounts without a password', () => {
    it('needs a provider sign-in (a password or nothing is CONFIRM_WITH_PROVIDER)', async () => {
      const { service, lockout } = setup();
      for (const input of [undefined, { password: 'anything' }]) {
        expect(
          await codeOf(
            service.confirm(socialUser, input, ERROR.CURRENT_PASSWORD_REQUIRED),
          ),
        ).toBe('CONFIRM_WITH_PROVIDER');
      }
      expect(lockout.beginAttempt).not.toHaveBeenCalled();
    });

    it('accepts a fresh sign-in for the linked identity', async () => {
      const { service } = setup();
      await expect(
        service.confirm(
          socialUser,
          { provider: 'google', idToken: 'g:g-sub-1' },
          ERROR.CURRENT_PASSWORD_REQUIRED,
        ),
      ).resolves.toBeUndefined();
    });

    it('refuses another identity, a bad token and an unlinked provider', async () => {
      const { service, apple } = setup();
      const confirm = (input: Parameters<typeof service.confirm>[1]) =>
        codeOf(
          service.confirm(socialUser, input, ERROR.CURRENT_PASSWORD_REQUIRED),
        );
      expect(
        await confirm({ provider: 'google', idToken: 'g:someone-else' }),
      ).toBe('REAUTH_FAILED');
      expect(await confirm({ provider: 'google', idToken: 'junk' })).toBe(
        'REAUTH_FAILED',
      );
      expect(
        await confirm({ provider: 'apple', identityToken: 'a:g-sub-1' }),
      ).toBe('PROVIDER_NOT_LINKED');
      // Not linked: Apple is never even asked.
      expect(apple.verifyIdentityToken).not.toHaveBeenCalled();
    });

    it('needs a sign-in from the last 5 minutes: an old, future or iat-less token is REAUTH_FAILED', async () => {
      const { service } = setup();
      const appleUser: ConfirmableUser = {
        ...socialUser,
        identities: [{ provider: AuthProvider.APPLE, providerUserId: 'a1' }],
      };
      const google = (idToken: string) =>
        codeOf(
          service.confirm(
            socialUser,
            { provider: 'google', idToken },
            ERROR.CURRENT_PASSWORD_REQUIRED,
          ),
        );
      const apple = (identityToken: string) =>
        codeOf(
          service.confirm(
            appleUser,
            { provider: 'apple', identityToken },
            ERROR.CURRENT_PASSWORD_REQUIRED,
          ),
        );
      // Fresh enough (a little clock skew into the future is fine).
      expect(await google('g:g-sub-1@0')).toBe('OK');
      expect(await google('g:g-sub-1@290')).toBe('OK');
      expect(await google('g:g-sub-1@-30')).toBe('OK');
      expect(await apple('a:a1@240')).toBe('OK');
      // Too old, too far in the future, or no iat at all.
      expect(await google('g:g-sub-1@310')).toBe('REAUTH_FAILED');
      expect(await google('g:g-sub-1@3600')).toBe('REAUTH_FAILED');
      expect(await google('g:g-sub-1@-600')).toBe('REAUTH_FAILED');
      expect(await google('g:g-sub-1@none')).toBe('REAUTH_FAILED');
      expect(await apple('a:a1@301')).toBe('REAUTH_FAILED');
      expect(await apple('a:a1@none')).toBe('REAUTH_FAILED');
    });

    it('names the provider in its messages', async () => {
      const { service } = setup();
      const appleUser: ConfirmableUser = {
        ...socialUser,
        identities: [{ provider: AuthProvider.APPLE, providerUserId: 'a1' }],
      };
      await expect(
        service.confirm(
          appleUser,
          { provider: 'apple', identityToken: 'a:other' },
          ERROR.CURRENT_PASSWORD_REQUIRED,
        ),
      ).rejects.toMatchObject({
        error: {
          code: 'REAUTH_FAILED',
          message: expect.stringContaining('Apple') as unknown,
        },
      });
    });

    it('503 when the provider isn’t set up on the server', async () => {
      const { service, google } = setup();
      google.isConfigured.mockReturnValue(false);
      expect(
        await codeOf(
          service.confirm(
            socialUser,
            { provider: 'google', idToken: 'g:g-sub-1' },
            ERROR.CURRENT_PASSWORD_REQUIRED,
          ),
        ),
      ).toBe('SIGN_IN_METHOD_UNAVAILABLE');
    });
  });
});

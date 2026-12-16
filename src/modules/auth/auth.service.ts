import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { CryptoService } from '../../common/crypto/crypto.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthContext } from '../../common/types/request.types';
import {
  checkPasswordStrength,
  hashPassword,
  verifyPassword,
} from '../../common/utils/password';
import { randomToken } from '../../common/utils/token';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthResult } from '../../types/auth.types';
import { AccessTokenService } from './access-token.service';
import { APP_USER_SELECT, toAppUser, type AppUserFields } from './auth.mapper';
import type { SignInInput, SignUpInput } from './dto/auth.dto';
import { EmailVerificationService } from './email-verification.service';
import { newUserData } from './new-user';
import { SessionService, type SessionDevice } from './session.service';
import { SignInLockoutService } from './sign-in-lockout.service';

// Who is signing in from where: for the lockout and the session's device info.
export interface ClientInfo extends SessionDevice {
  ip: string;
}

// email sign-up / sign-in, refresh, sign-out; every sign-in ends in startSession
@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  // bcrypt hash of a random password, compared against for unknown emails.
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly tokens: AccessTokenService,
    private readonly sessions: SessionService,
    private readonly lockout: SignInLockoutService,
    private readonly verification: EmailVerificationService,
  ) {}

  // Hash the dummy password in the background now, not on the first sign-in.
  onModuleInit(): void {
    void this.getDummyHash();
  }

  async signUp(input: SignUpInput, client: ClientInfo): Promise<AuthResult> {
    const { name, email, password } = input;
    const weak = checkPasswordStrength(password, { email, name });
    if (weak) {
      throw new AppException(HttpStatus.BAD_REQUEST, {
        code: ERROR.WEAK_PASSWORD.code,
        message: weak,
      });
    }

    const existing = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existing) {
      throw new AppException(HttpStatus.CONFLICT, ERROR.EMAIL_IN_USE);
    }

    const passwordHash = await hashPassword(password);

    let user: AppUserFields;
    try {
      // One nested write = one transaction: the user never exists without Preferences.
      user = await this.prisma.user.create({
        data: newUserData(this.crypto, {
          email,
          name,
          passwordHash,
          timezone: input.timezone,
        }),
        select: APP_USER_SELECT,
      });
    } catch (err) {
      // Two sign-ups with the same email at once: the second loses here.
      if (isUniqueViolation(err)) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.EMAIL_IN_USE);
      }
      throw err;
    }

    const result = await this.startSession(user, client);
    // Welcome + verify link. Never fails sign-up (a mail outage is logged).
    await this.verification.sendSignUpEmails(user);
    return result;
  }

  async signIn(input: SignInInput, client: ClientInfo): Promise<AuthResult> {
    const { email, password } = input;
    // count before the password check so parallel tries can't slip past
    await redisOr503(this.lockout.beginAttempt(email, client.ip));

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { ...APP_USER_SELECT, passwordHash: true },
    });
    const ok = await this.checkPassword(password, user?.passwordHash);
    if (!user || !ok) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.WRONG_CREDENTIALS);
    }

    await redisOr503(this.lockout.clear(email, client.ip));
    return this.startSession(user, client);
  }

  // refresh tokens work once; a replay ends the session
  async refresh(refreshToken: string): Promise<AuthResult> {
    const spent = await redisOr503(
      this.sessions.spendRefreshToken(refreshToken),
    );
    if (spent.status === 'replay') {
      this.logger.warn(
        `Refresh token reused; ending session ${spent.sessionId}`,
      );
      await redisOr503(this.sessions.revoke(spent.sessionId));
    }
    if (spent.status !== 'ok') {
      if (spent.status === 'replay') {
        await this.throwIfSuspendedSession(spent.sessionId);
      }
      throw sessionExpired();
    }

    const { sessionId } = spent;
    const session = await redisOr503(this.sessions.get(sessionId));
    if (!session) {
      // Ended by a suspension (block 5.4): say so, while it still holds.
      await this.throwIfSuspendedSession(sessionId);
      throw sessionExpired();
    }

    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
      select: { ...APP_USER_SELECT, suspendedAt: true },
    });
    if (!user) {
      await redisOr503(this.sessions.revoke(sessionId));
      throw sessionExpired();
    }
    if (user.suspendedAt) {
      await redisOr503(this.sessions.revoke(sessionId));
      throw accountSuspended();
    }

    // A refresh is activity: slide the session (still at most once an hour).
    await redisOr503(this.sessions.touch(sessionId, session));
    return this.issue(user, sessionId);
  }

  // constant-time check: runs bcrypt on a dummy hash when there is none
  async checkPassword(
    password: string,
    hash: string | null | undefined,
  ): Promise<boolean> {
    const ok = await verifyPassword(
      password,
      hash ?? (await this.getDummyHash()),
    );
    return ok && !!hash;
  }

  async signOut(auth: AuthContext): Promise<void> {
    await redisOr503(this.sessions.revoke(auth.sessionId));
  }

  // start session; suspension checked after storing it, on a fresh read (race-safe)
  async startSession(
    user: AppUserFields,
    device: SessionDevice,
  ): Promise<AuthResult> {
    const { sessionId } = await redisOr503(
      this.sessions.create(user.id, {
        userAgent: device.userAgent,
        platform: device.platform,
        appVersion: device.appVersion,
      }),
    );
    await this.refuseIfSuspended(user.id, sessionId);
    return this.issue(user, sessionId);
  }

  // Ends `sessionId` and answers `403 ACCOUNT_SUSPENDED` if the user is suspended.
  private async refuseIfSuspended(
    userId: string,
    sessionId: string,
  ): Promise<void> {
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { suspendedAt: true },
    });
    if (!row?.suspendedAt) return;
    await redisOr503(this.sessions.revoke(sessionId));
    throw accountSuspended();
  }

  // refresh on a suspended-ended session: 403 while still suspended, else 401
  private async throwIfSuspendedSession(sessionId: string): Promise<void> {
    const userId = await redisOr503(
      this.sessions.suspendedSessionUser(sessionId),
    );
    if (!userId) return;
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { suspendedAt: true },
    });
    if (row?.suspendedAt) throw accountSuspended();
  }

  private async issue(
    user: AppUserFields,
    sessionId: string,
  ): Promise<AuthResult> {
    const [{ accessToken, expiresIn }, refreshToken] = await Promise.all([
      this.tokens.sign({ userId: user.id, sessionId }),
      redisOr503(this.sessions.issueRefreshToken(sessionId)),
    ]);
    return { user: toAppUser(user), accessToken, refreshToken, expiresIn };
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= hashPassword(randomToken());
    return this.dummyHash;
  }
}

const redisLogger = new Logger('AuthRedis');

// redis down → 503 AUTH_UNAVAILABLE, never skip the check
export async function redisOr503<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof AppException) throw err;
    redisLogger.warn(`Redis unavailable for auth: ${String(err)}`);
    throw new AppException(
      HttpStatus.SERVICE_UNAVAILABLE,
      ERROR.AUTH_UNAVAILABLE,
    );
  }
}

const sessionExpired = () =>
  new AppException(HttpStatus.UNAUTHORIZED, ERROR.SESSION_EXPIRED);

// Block 5.4: the account is suspended (sign-in, refresh, staff sign-in).
export const accountSuspended = () =>
  new AppException(HttpStatus.FORBIDDEN, ERROR.ACCOUNT_SUSPENDED);

export function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

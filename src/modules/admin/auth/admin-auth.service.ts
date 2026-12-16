import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { AppException } from '../../../common/errors/app.exception';
import type {
  AppRequest,
  StaffContext,
} from '../../../common/types/request.types';
import { randomToken, sha256 } from '../../../common/utils/token';
import type { StaffRole } from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import type {
  AdminMe,
  AdminSession,
  AdminSignInStep,
  StaffUser,
} from '../../../types/admin.types';
import { AccessTokenService } from '../../auth/access-token.service';
import { countAttempt } from '../../auth/attempt-limit';
import { ADMIN_SESSION_TTL_SEC } from '../../auth/auth.constants';
import {
  accountSuspended,
  AuthService,
  redisOr503,
} from '../../auth/auth.service';
import type { SignInInput } from '../../auth/dto/auth.dto';
import { SessionService, type SessionDevice } from '../../auth/session.service';
import {
  lockedException,
  SignInLockoutService,
} from '../../auth/sign-in-lockout.service';
import { ADMIN_CLOCK, type AdminClock } from '../admin.clock';
import { AuditService } from '../audit/audit.service';
import {
  ADMIN_REDIS_KEYS,
  ADMIN_SIGN_IN_TICKET_TTL_SEC,
  TOTP_ISSUER,
  TOTP_LOCK_SEC,
  TOTP_MAX_FAILURES,
  TOTP_SECRET_CONTEXT,
  TOTP_USED_STEP_TTL_SEC,
} from './admin-auth.constants';
import type { AdminTotpInput } from './dto/admin-auth.dto';
import { staffSetupCodeMatches } from './setup-code';
import {
  base32Encode,
  generateTotpSecret,
  otpauthUri,
  verifyTotp,
} from './totp';

export interface AdminClientInfo extends SessionDevice {
  ip: string;
}

/** What the sign-in ticket holds in Redis. Nothing secret. */
interface SignInTicket {
  userId: string;
}

/**
 * Remembers the TOTP step just used, unless it (or a later one) was used
 * already. One atomic step, so two requests with the same code can't both
 * pass. Returns 1 when the step is new.
 *
 * KEYS[1] last step; ARGV[1] step; ARGV[2] TTL seconds.
 */
const USE_STEP_SCRIPT = `
local last = tonumber(redis.call('GET', KEYS[1]) or '-1')
local step = tonumber(ARGV[1])
if step <= last then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

const STAFF_SELECT = {
  id: true,
  name: true,
  email: true,
  staffRole: true,
} as const;

/**
 * Staff sign-in (block 5.2, docs/backend.md section 19): email + password,
 * then a TOTP code, then a 12-hour staff session.
 *
 * - The password step reuses app sign-in's lockout (5 failures per email +
 *   IP → 15 minutes, counted before checking) and its constant-time
 *   password check. A user who isn't staff gets `WRONG_CREDENTIALS` exactly
 *   like a wrong password (same status, message, timing and lockout count).
 * - It answers with a single-use ticket (Redis, 10 minutes; only its
 *   SHA-256 is stored), never a session.
 * - Without two-factor yet, the password step also makes a new secret,
 *   stores it encrypted (pending) and returns it once for the authenticator
 *   app; the first right code, **with the one-time setup code** a super admin
 *   handed over (`setup-code.ts`), turns two-factor on.
 * - Codes: ±1 step of 30 s; 5 wrong codes per staff member → 15 minutes;
 *   a step, or an earlier one, can't be used twice.
 */
@Injectable()
export class AdminAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly redis: RedisService,
    private readonly auth: AuthService,
    private readonly tokens: AccessTokenService,
    private readonly sessions: SessionService,
    private readonly lockout: SignInLockoutService,
    private readonly audit: AuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async signIn(
    input: SignInInput,
    client: AdminClientInfo,
  ): Promise<AdminSignInStep> {
    const { email, password } = input;
    await redisOr503(this.lockout.beginAttempt(email, client.ip));

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        ...STAFF_SELECT,
        passwordHash: true,
        totpEnabledAt: true,
        suspendedAt: true,
      },
    });
    const ok = await this.auth.checkPassword(password, user?.passwordHash);
    // Not staff: the same answer as a wrong password, and the try still
    // counts, so the endpoint can't be used to find staff accounts.
    if (!user || !ok || !user.staffRole) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.WRONG_CREDENTIALS);
    }
    await redisOr503(this.lockout.clear(email, client.ip));
    // Suspension ends staff access too (block 5.4). Only said after the right
    // password, so it tells nobody else anything.
    if (user.suspendedAt) throw accountSuspended();

    const ticket = randomToken();
    await redisOr503(
      this.redis.client.set(
        ADMIN_REDIS_KEYS.signInTicket(sha256(ticket)),
        JSON.stringify({ userId: user.id } satisfies SignInTicket),
        'EX',
        ADMIN_SIGN_IN_TICKET_TTL_SEC,
      ),
    );
    const expiresIn = ADMIN_SIGN_IN_TICKET_TTL_SEC;
    if (user.totpEnabledAt) return { step: 'totp', ticket, expiresIn };

    // First sign-in: a new pending secret each time until one is confirmed.
    const secret = generateTotpSecret();
    try {
      const encrypted = await this.crypto.encryptFor(
        user.id,
        secret.toString('base64'),
        TOTP_SECRET_CONTEXT,
      );
      await this.prisma.user.updateMany({
        where: { id: user.id, totpEnabledAt: null },
        data: { totpSecretEnc: Uint8Array.from(encrypted) },
      });
      return {
        step: 'totp-setup',
        ticket,
        expiresIn,
        secret: base32Encode(secret),
        otpauthUri: otpauthUri({
          issuer: TOTP_ISSUER,
          account: user.email,
          secret,
        }),
      };
    } finally {
      secret.fill(0);
    }
  }

  async verifyTotp(
    input: AdminTotpInput,
    client: AdminClientInfo,
    req: AppRequest,
  ): Promise<AdminSession> {
    const ticketKey = ADMIN_REDIS_KEYS.signInTicket(sha256(input.ticket));
    const ticket = parseTicket(
      await redisOr503(this.redis.client.get(ticketKey)),
    );
    if (!ticket) throw signInExpired();
    const { userId } = ticket;

    const secondsLeft = await redisOr503(
      countAttempt(
        this.redis.client,
        ADMIN_REDIS_KEYS.totpFails(userId),
        TOTP_MAX_FAILURES,
        TOTP_LOCK_SEC,
      ),
    );
    if (secondsLeft > 0) throw lockedException(secondsLeft);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        ...STAFF_SELECT,
        totpSecretEnc: true,
        totpEnabledAt: true,
        totpSetupCodeHash: true,
        totpSetupCodeExpiresAt: true,
        suspendedAt: true,
      },
    });
    if (!user?.staffRole || !user.totpSecretEnc) {
      await redisOr503(this.redis.client.del(ticketKey));
      throw signInExpired();
    }
    // Suspended after the password step (block 5.4): the ticket is no use.
    if (user.suspendedAt) {
      await redisOr503(this.redis.client.del(ticketKey));
      throw accountSuspended();
    }

    const now = this.clock();
    // Setting up two-factor also needs the one-time code a super admin handed over, so a
    // password alone can't enrol someone else's authenticator. A wrong one counts toward
    // the lockout above. The ticket keeps working (as for a wrong TOTP code).
    const settingUp = !user.totpEnabledAt;
    const setupCode = {
      hash: user.totpSetupCodeHash,
      expiresAt: user.totpSetupCodeExpiresAt,
    };
    if (settingUp && !staffSetupCodeMatches(setupCode, input.setupCode, now)) {
      throw setupCodeInvalid();
    }
    const secret = Buffer.from(
      await this.crypto.decryptFor(
        user.id,
        user.totpSecretEnc,
        TOTP_SECRET_CONTEXT,
      ),
      'base64',
    );
    let step: number | null;
    try {
      step = verifyTotp(secret, input.code, now.getTime());
    } finally {
      secret.fill(0);
    }
    if (step === null) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.TOTP_INVALID);
    }
    const fresh = await redisOr503(
      this.redis.client.eval(
        USE_STEP_SCRIPT,
        1,
        ADMIN_REDIS_KEYS.totpLastStep(user.id),
        step,
        TOTP_USED_STEP_TTL_SEC,
      ),
    );
    if (Number(fresh) !== 1) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.TOTP_REUSED);
    }

    // Spend the ticket. Losing a race for it means another request already signed in with it.
    if (!(await redisOr503(this.redis.client.getdel(ticketKey)))) {
      throw signInExpired();
    }
    await redisOr503(
      this.redis.client.del(ADMIN_REDIS_KEYS.totpFails(user.id)),
    );

    if (settingUp) {
      await this.prisma.$transaction(async (tx) => {
        // The code is spent here: only if it is still the one checked above (a new code or
        // a reset in between wins).
        const { count } = await tx.user.updateMany({
          where: {
            id: user.id,
            totpEnabledAt: null,
            totpSetupCodeHash: setupCode.hash,
          },
          data: {
            totpEnabledAt: now,
            totpSetupCodeHash: null,
            totpSetupCodeExpiresAt: null,
          },
        });
        if (!count) throw setupCodeInvalid();
        await this.audit.recordForRequest(
          req,
          {
            actorId: user.id,
            action: 'staff.totp-enabled',
            targetType: 'user',
            targetId: user.id,
          },
          tx,
        );
      });
    }

    const { sessionId, session } = await redisOr503(
      this.sessions.create(user.id, deviceOf(client), now, {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      }),
    );
    try {
      await this.audit.recordForRequest(req, {
        actorId: user.id,
        action: 'staff.sign-in',
        targetType: 'user',
        targetId: user.id,
        meta: { role: user.staffRole, totpSetup: settingUp },
      });
    } catch (err) {
      // No session without its audit row.
      await this.sessions.revoke(sessionId).catch(() => undefined);
      throw err;
    }

    const { accessToken, expiresIn } = await this.tokens.sign(
      { userId: user.id, sessionId },
      now,
      'admin',
    );
    return {
      staff: toStaffUser(user, user.staffRole),
      accessToken,
      expiresIn,
      expiresAt: session.expiresAt!,
    };
  }

  async signOut(staff: StaffContext): Promise<void> {
    await redisOr503(this.sessions.revoke(staff.sessionId));
  }

  async me(staff: StaffContext): Promise<AdminMe> {
    const [user, session] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: staff.userId },
        select: { ...STAFF_SELECT, totpEnabledAt: true },
      }),
      redisOr503(this.sessions.get(staff.sessionId)),
    ]);
    if (!user) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.SESSION_EXPIRED);
    }
    return {
      staff: toStaffUser(user, staff.role),
      totpEnabledAt: user.totpEnabledAt?.toISOString() ?? null,
      session: { expiresAt: session?.expiresAt ?? null },
    };
  }
}

function toStaffUser(
  user: { id: string; name: string; email: string },
  role: StaffRole,
): StaffUser {
  return { id: user.id, name: user.name, email: user.email, role };
}

function parseTicket(raw: string | null): SignInTicket | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SignInTicket>;
    return typeof parsed.userId === 'string' ? { userId: parsed.userId } : null;
  } catch {
    return null;
  }
}

function deviceOf(client: AdminClientInfo): SessionDevice {
  return { userAgent: client.userAgent, platform: 'web' };
}

const setupCodeInvalid = () =>
  new AppException(HttpStatus.UNAUTHORIZED, ERROR.TOTP_SETUP_CODE_INVALID);

const signInExpired = () =>
  new AppException(HttpStatus.UNAUTHORIZED, ERROR.ADMIN_SIGN_IN_EXPIRED);

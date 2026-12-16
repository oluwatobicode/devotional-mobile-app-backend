import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR } from '../../../common/constants/messages.config';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator';
import { AppException } from '../../../common/errors/app.exception';
import { isAdminRoute } from '../../../common/guards/admin-route';
import { bearerToken } from '../../../common/guards/session.guard';
import type {
  AppRequest,
  AuthContext,
} from '../../../common/types/request.types';
import type { StaffRole } from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  AccessTokenError,
  AccessTokenService,
} from '../../auth/access-token.service';
import { SessionService, type SessionRecord } from '../../auth/session.service';
import { ADMIN_CLOCK, type AdminClock } from '../admin.clock';
import { STAFF_ROLES_KEY, staffRoleAllowed } from './staff.decorator';

/**
 * Global guard for the staff panel. Does nothing on other routes (those are
 * SessionGuard's). On every `/v1/admin/*` route except `@Public()` ones
 * (sign-in and the TOTP step):
 *
 * - a staff access token (audience `lamba-admin`; an app token is 401
 *   UNAUTHORIZED here) → 401 UNAUTHORIZED / SESSION_EXPIRED as in the app;
 * - a live staff session in Redis (`kind: 'admin'`, before its fixed
 *   `expiresAt`, 12 hours after sign-in) → 401 SESSION_EXPIRED;
 * - the caller's `staffRole`, read from the database on this request (one
 *   primary-key read; staff traffic is small), so a demotion or removal
 *   takes effect on the next request. No longer staff → the session is ended
 *   and 403 NOT_STAFF. Suspended (block 5.4) → the session is ended and
 *   403 ACCOUNT_SUSPENDED. Role not allowed by `@Staff(…)` → 403
 *   STAFF_ROLE_REQUIRED (default: super admins only);
 * - Redis unreachable → 503 AUTH_UNAVAILABLE (fails closed).
 *
 * Sets `req.auth` (for the rate limiter) and `req.staff` (@CurrentStaff()).
 */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: AccessTokenService,
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AppRequest>();
    if (!isAdminRoute(req)) return true;

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      return true;
    }

    const now = this.clock();
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.UNAUTHORIZED);
    }

    let auth: AuthContext;
    try {
      auth = await this.tokens.verify(token, now, 'admin');
    } catch (err) {
      const expired =
        err instanceof AccessTokenError && err.reason === 'expired';
      throw new AppException(
        HttpStatus.UNAUTHORIZED,
        expired ? ERROR.SESSION_EXPIRED : ERROR.UNAUTHORIZED,
      );
    }

    const session = await this.redis(() => this.sessions.get(auth.sessionId));
    if (!isLiveStaffSession(session, auth.userId, now)) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.SESSION_EXPIRED);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: auth.userId },
      select: { staffRole: true, suspendedAt: true },
    });
    if (!user) {
      await this.redis(() => this.sessions.revoke(auth.sessionId));
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.SESSION_EXPIRED);
    }
    if (user.suspendedAt) {
      // Suspension ends staff access too (block 5.4). Suspending already
      // ended every session; this catches one started in the meantime.
      await this.redis(() => this.sessions.revoke(auth.sessionId));
      throw new AppException(HttpStatus.FORBIDDEN, ERROR.ACCOUNT_SUSPENDED);
    }
    if (!user.staffRole) {
      // Removed from staff: this session has no further use.
      await this.redis(() => this.sessions.revoke(auth.sessionId));
      throw new AppException(HttpStatus.FORBIDDEN, ERROR.NOT_STAFF);
    }

    const allowed = this.reflector.getAllAndOverride<StaffRole[] | undefined>(
      STAFF_ROLES_KEY,
      targets,
    );
    if (!staffRoleAllowed(user.staffRole, allowed)) {
      throw new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_ROLE_REQUIRED);
    }

    req.auth = auth;
    req.staff = { ...auth, role: user.staffRole };
    return true;
  }

  private async redis<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      this.logger.warn(`Could not check the staff session: ${String(err)}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }
  }
}

/** A staff session of this user that hasn't reached its 12-hour end. */
export function isLiveStaffSession(
  session: SessionRecord | null,
  userId: string,
  now: Date,
): session is SessionRecord {
  if (!session || session.kind !== 'admin' || session.userId !== userId) {
    return false;
  }
  const end = Date.parse(session.expiresAt ?? '');
  return !Number.isNaN(end) && now.getTime() < end;
}

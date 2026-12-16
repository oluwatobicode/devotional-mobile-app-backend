import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AccessTokenError,
  AccessTokenService,
} from '../../modules/auth/access-token.service';
import {
  SessionService,
  type SessionRecord,
} from '../../modules/auth/session.service';
import { ERROR } from '../constants/messages.config';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { AppException } from '../errors/app.exception';
import type { AppRequest, AuthContext } from '../types/request.types';
import { isAdminRoute } from './admin-route';

/**
 * Global guard: every route needs `Authorization: Bearer <access token>` and
 * a live Redis session, except routes marked `@Public()`.
 *
 * Staff panel routes (`/v1/admin/*`) are left to AdminGuard, which wants a
 * staff token instead; an app token is refused there, and a staff token is
 * refused here (its audience is `lamba-admin`).
 *
 * - no / malformed / forged token → 401 UNAUTHORIZED
 * - expired token, or its session ended → 401 SESSION_EXPIRED (refresh, or sign in)
 * - Redis unreachable → 503 AUTH_UNAVAILABLE. Fails closed (a revoked session
 *   must never get through), but with 503 rather than 401 so the app retries
 *   instead of signing the user out over an outage.
 *
 * Sets `req.auth = { userId, sessionId }` for @CurrentUser() and the rate limiter.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  private readonly logger = new Logger(SessionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: AccessTokenService,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(
      IS_PUBLIC_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AppRequest>();
    if (isAdminRoute(req)) return true;
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.UNAUTHORIZED);
    }

    let auth: AuthContext;
    try {
      auth = await this.tokens.verify(token);
    } catch (err) {
      const expired =
        err instanceof AccessTokenError && err.reason === 'expired';
      throw new AppException(
        HttpStatus.UNAUTHORIZED,
        expired ? ERROR.SESSION_EXPIRED : ERROR.UNAUTHORIZED,
      );
    }

    let session: SessionRecord | null;
    try {
      session = await this.sessions.get(auth.sessionId);
    } catch (err) {
      this.logger.warn(`Could not check the session: ${String(err)}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }
    if (
      !session ||
      session.userId !== auth.userId ||
      session.kind === 'admin'
    ) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.SESSION_EXPIRED);
    }

    // Sliding TTL; a failed write here must not fail the request.
    await this.sessions
      .touch(auth.sessionId, session)
      .catch((err: unknown) =>
        this.logger.warn(`Could not extend the session: ${String(err)}`),
      );

    req.auth = auth;
    return true;
  }
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match ? match[1] : null;
}

import {
  createParamDecorator,
  ExecutionContext,
  HttpStatus,
} from '@nestjs/common';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import type { AppRequest, AuthContext } from '../types/request.types';

/**
 * The signed-in caller, `{ userId, sessionId }`, set by SessionGuard.
 *
 *   @Get() me(@CurrentUser() { userId }: AuthContext) { … }
 *
 * Throws 401 if used on a @Public() route that was called without signing in.
 */
export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthContext => {
    const auth = ctx.switchToHttp().getRequest<AppRequest>().auth;
    if (!auth)
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.UNAUTHORIZED);
    return auth;
  },
);

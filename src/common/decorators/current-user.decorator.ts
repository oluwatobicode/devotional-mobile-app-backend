import {
  createParamDecorator,
  ExecutionContext,
  HttpStatus,
} from '@nestjs/common';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import type { AppRequest, AuthContext } from '../types/request.types';

// signed-in caller from SessionGuard; 401 on a @Public() route without sign-in
export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthContext => {
    const auth = ctx.switchToHttp().getRequest<AppRequest>().auth;
    if (!auth)
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.UNAUTHORIZED);
    return auth;
  },
);

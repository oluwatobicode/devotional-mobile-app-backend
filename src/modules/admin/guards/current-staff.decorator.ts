import {
  createParamDecorator,
  ExecutionContext,
  HttpStatus,
} from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type {
  AppRequest,
  StaffContext,
} from '../../../common/types/request.types';

// signed-in staff member, role read fresh each request
export const CurrentStaff = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): StaffContext => {
    const staff = ctx.switchToHttp().getRequest<AppRequest>().staff;
    if (!staff)
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.UNAUTHORIZED);
    return staff;
  },
);

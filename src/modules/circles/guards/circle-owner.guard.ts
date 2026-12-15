import {
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import { CircleBadge } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  CircleMemberGuard,
  type CircleAccessRequest,
} from './circle-member.guard';

export const CIRCLE_ADMINS_ALLOWED_KEY = 'circleAdminsAllowed';

/**
 * On a route behind CircleOwnerGuard: admins may do it too. backend.md §8:
 * "Owner and admins can rename, change the challenge, manage roles, remove
 * members, renew the code." Deleting the circle is the owner's alone.
 */
export const CircleAdminsAllowed = () =>
  SetMetadata(CIRCLE_ADMINS_ALLOWED_KEY, true);

/**
 * CircleMemberGuard (404 for anyone outside the circle), then: the owner
 * only, or the owner and admins on a route marked `@CircleAdminsAllowed()`.
 * A member without the right badge gets `403 CIRCLE_OWNER_ONLY` /
 * `CIRCLE_ADMIN_ONLY` (they already know the circle exists).
 */
@Injectable()
export class CircleOwnerGuard extends CircleMemberGuard {
  constructor(
    prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {
    super(prisma);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await super.canActivate(context);
    const { badge } = context
      .switchToHttp()
      .getRequest<CircleAccessRequest>().circleMembership!;
    const adminsAllowed =
      this.reflector.get<boolean | undefined>(
        CIRCLE_ADMINS_ALLOWED_KEY,
        context.getHandler(),
      ) ?? false;

    if (badge === CircleBadge.OWNER) return true;
    if (adminsAllowed && badge === CircleBadge.ADMIN) return true;
    throw new AppException(
      HttpStatus.FORBIDDEN,
      adminsAllowed ? ERROR.CIRCLE_ADMIN_ONLY : ERROR.CIRCLE_OWNER_ONLY,
    );
  }
}

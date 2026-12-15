import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { AppRequest } from '../../../common/types/request.types';
import type { CircleBadge, CircleRole } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

/** The caller's place in the circle named by `:id`, set by CircleMemberGuard. */
export interface CircleMembership {
  /** `CircleMember.id` */
  memberId: string;
  circleId: string;
  userId: string;
  role: CircleRole;
  badge: CircleBadge | null;
}

export interface CircleAccessRequest extends AppRequest {
  circleMembership?: CircleMembership;
}

/** Any UUID (`Circle.id` is `uuid()`); anything else can't be a circle. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const circleNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.CIRCLE_NOT_FOUND);

/**
 * Routes under `/circles/:id`: the caller must be in the circle (a member
 * row with no `leftAt`, in a circle that isn't deleted). Anyone else,
 * a malformed id and a circle that doesn't exist all get the same
 * `404 CIRCLE_NOT_FOUND`, so circle ids can't be probed.
 *
 * Runs after the global SessionGuard (which sets `req.auth`). Sets
 * `req.circleMembership`; read it with `@CurrentMembership()`.
 */
@Injectable()
export class CircleMemberGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<CircleAccessRequest>();
    const userId = req.auth?.userId;
    const circleId = req.params.id;
    if (!userId) {
      // A programming error: circle routes are signed-in routes.
      throw new Error('CircleMemberGuard needs a signed-in route');
    }
    if (typeof circleId !== 'string' || !UUID_PATTERN.test(circleId)) {
      throw circleNotFound();
    }

    const member = await this.prisma.circleMember.findFirst({
      where: {
        circleId,
        userId,
        leftAt: null,
        circle: { deletedAt: null },
      },
      select: { id: true, circleId: true, role: true, badge: true },
    });
    if (!member) throw circleNotFound();

    req.circleMembership = {
      memberId: member.id,
      circleId: member.circleId,
      userId,
      role: member.role,
      badge: member.badge,
    };
    return true;
  }
}

/** The caller's membership, on a route behind CircleMemberGuard / CircleOwnerGuard. */
export const CurrentMembership = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): CircleMembership => {
    const membership = ctx
      .switchToHttp()
      .getRequest<CircleAccessRequest>().circleMembership;
    if (!membership) {
      throw new Error('@CurrentMembership() needs CircleMemberGuard');
    }
    return membership;
  },
);

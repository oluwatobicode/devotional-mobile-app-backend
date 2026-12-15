import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { BoardModule } from './board/board.module';
import { CircleMembersService } from './circle-members.service';
import { CirclesController } from './circles.controller';
import { CirclesService } from './circles.service';
import { CircleMemberGuard } from './guards/circle-member.guard';
import { CircleOwnerGuard } from './guards/circle-owner.guard';
import { InviteIpThrottleGuard } from './guards/invite-ip-throttle.guard';
import { InvitesController } from './invites.controller';
import { CircleWallService } from './circle-wall.service';
import { CircleHelpController } from './help/help.controller';
import { CircleHelpService } from './help/help.service';
import { RequestsController } from './requests/requests.controller';
import { RequestsService } from './requests/requests.service';
import { TestimoniesController } from './testimonies/testimonies.controller';
import { TestimoniesService } from './testimonies/testimonies.service';

/**
 * Circles (block 4.4), invites and members (4.5), nudges and gap covers (4.7). Needs Prisma and Redis (global) and
 * NotificationsService (`notify` in the action's transaction). Exports the guards and the
 * services for the circle blocks that follow (4.6–4.9). Account deletion uses the plain
 * functions in `circle-membership.ts` and needs nothing from here.
 */
@Module({
  imports: [NotificationsModule, BoardModule],
  controllers: [
    CirclesController,
    InvitesController,
    TestimoniesController,
    RequestsController,
    CircleHelpController,
  ],
  providers: [
    CirclesService,
    TestimoniesService,
    RequestsService,
    CircleWallService,
    CircleHelpService,
    CircleMembersService,
    CircleMemberGuard,
    CircleOwnerGuard,
    InviteIpThrottleGuard,
  ],
  exports: [
    BoardModule,
    CirclesService,
    CircleMembersService,
    CircleMemberGuard,
    CircleOwnerGuard,
  ],
})
export class CirclesModule {}

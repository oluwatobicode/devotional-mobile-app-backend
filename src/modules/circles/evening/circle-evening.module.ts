import { Module } from '@nestjs/common';
import { NotificationsService } from '../../notifications/notifications.service';
import { BoardModule } from '../board/board.module';
import {
  CircleEveningService,
  EVENING_CLOCK,
  systemEveningClock,
} from './circle-evening.service';

/**
 * The circle evening summary (block 4.9). Used by the worker's `circle-evening` job; needs
 * Prisma and Redis (global), the boards and `notify`. `NotificationsService` is provided here
 * rather than importing NotificationsModule, which would bring the inbox controller along.
 */
@Module({
  imports: [BoardModule],
  providers: [
    CircleEveningService,
    NotificationsService,
    { provide: EVENING_CLOCK, useValue: systemEveningClock },
  ],
  exports: [CircleEveningService],
})
export class CircleEveningModule {}

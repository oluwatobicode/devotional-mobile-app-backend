import { Module } from '@nestjs/common';
import { NotificationsService } from '../../notifications/notifications.service';
import { BoardModule } from '../board/board.module';
import {
  CircleEveningService,
  EVENING_CLOCK,
  systemEveningClock,
} from './circle-evening.service';

// evening summary; provides NotificationsService to avoid the inbox controller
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

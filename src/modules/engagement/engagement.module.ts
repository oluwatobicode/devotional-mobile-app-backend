import { Module } from '@nestjs/common';
import {
  ENGAGEMENT_CLOCK,
  EngagementService,
  systemEngagementClock,
} from './engagement.service';

// engagement module; fills and reads UserEngagement
@Module({
  providers: [
    EngagementService,
    { provide: ENGAGEMENT_CLOCK, useValue: systemEngagementClock },
  ],
  exports: [EngagementService],
})
export class EngagementModule {}
